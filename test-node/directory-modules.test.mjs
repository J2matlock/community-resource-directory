import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import '../public/js/search.js';
import {
  COST_LABELS, DV, INTAKE_LABELS, MODE_LABELS, PLAN_UNLISTED_LABEL, UNSPECIFIED_PLAN,
  accessLabels, checkedLine, defaultOrder, entryLines, formatDate, linkId, listingUrl,
  mapsHref, plainText, safeContact, safeWebsite, sensitiveListing, shareText, telHref,
  textMessage, websiteLabel,
} from '../public/js/directory/format.js';
import {
  clearFilters, drawnKey, filterUrl, initialState, parseDirectoryUrl,
  sharedListIds, singleListingId,
} from '../public/js/directory/url-state.js';
import {
  filterValueLabel, filtersActive, matchesFilters, splitNotes, wishesLine,
} from '../public/js/directory/search-ui.js';
import { renderPage } from '../scripts/apply-region.mjs';
import { REGION } from '../src/region.js';

const sampleListing = {
  id: 'pantry-1',
  name: 'River Food Pantry',
  category: 'Food',
  status: 'Active',
  phone: '(518) 555-0100',
  address: '10 Main St, Glens Falls, NY 12801',
  hours: 'Mon-Fri 9am-3pm',
  website: 'https://www.example.org/pantry',
  serves_counties: ['Warren'],
  medicaid_plans: [],
  cost: ['Free'],
  age_groups: [],
  intake_method: ['walk_in', 'phone'],
  service_modes: ['in_person'],
  last_verified: '2026-10-15',
  eligibility: 'Residents of Warren County',
};

const dvListing = {
  id: 'dv-program',
  public_id: 'h-9xyz12',
  name: 'Safe Harbor Services',
  category: DV,
  is_sensitive: true,
  status: 'Active',
  phone: '(518) 793-9496',
  address: '100 Office Ave',
  website: 'https://example.org/safe',
  serves_counties: ['Warren', 'Washington'],
  medicaid_plans: [],
  cost: ['Free'],
  age_groups: [],
  last_verified: '2026-11-01',
};

test('format.js pure formatting, URL safety and DV redaction helpers', () => {
  assert.equal(telHref('211'), 'tel:211');
  assert.equal(telHref('(518) 555-0100'), 'tel:+15185550100');
  assert.equal(telHref('(518) 555-0100 x42'), 'tel:+15185550100,42');
  assert.equal(telHref('not-a-phone'), null);

  assert.equal(safeWebsite('https://example.org/help'), 'https://example.org/help');
  assert.equal(safeWebsite('http://example.org/'), 'http://example.org/');
  assert.equal(safeWebsite('javascript:alert(1)'), null);
  assert.equal(safeWebsite('https://user:pass@example.org/'), null);
  assert.equal(websiteLabel('https://www.example.org/pantry'), 'example.org');

  assert.match(mapsHref('10 Main St, Glens Falls, NY'), /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/);
  assert.equal(mapsHref('P.O. Box 123, Glens Falls, NY'), null);
  assert.equal(mapsHref(''), null);

  assert.match(formatDate('2026-10-15'), /October 15, 2026/);
  assert.equal(formatDate(''), '');
  assert.match(checkedLine(sampleListing), /^Confirmed with the program: October 15, 2026$/);
  assert.match(checkedLine({ last_checked_online: '2026-10-15' }), /^Checked online: October 15, 2026$/);
  assert.equal(checkedLine({}), 'Not yet checked');

  assert.equal(accessLabels(['walk_in', 'constructor', 'toString', 'phone'], INTAKE_LABELS), 'Walk-in \u00b7 Phone');
  assert.equal(accessLabels(['telehealth', '__proto__', 'in_person'], MODE_LABELS), 'Telehealth \u00b7 In person');
  assert.equal(plainText('A \u2014 B\u2026 \u201chi\u201d \u00b7 \x07'), 'A - B... "hi" - ');

  assert.equal(sensitiveListing(sampleListing), false);
  assert.equal(sensitiveListing(dvListing), true);
  assert.equal(linkId(sampleListing), 'pantry-1');
  assert.equal(linkId(dvListing), 'h-9xyz12');
  assert.equal(linkId({ id: 'dv-no-pub', category: DV }), '');
  assert.equal(listingUrl(dvListing, 'https://example.test'), 'https://example.test/listing/h-9xyz12');

  assert.equal(safeContact({ phone: '' }), '211');
  assert.equal(textMessage(dvListing), 'Number to call: (518) 793-9496');
  assert.equal(shareText(dvListing), 'Number to call: (518) 793-9496');
  assert.doesNotMatch(shareText(dvListing), /Safe Harbor|Office Ave|example\.org/);

  assert.deepEqual(entryLines(sampleListing, 0, false), [
    'River Food Pantry',
    'Phone: (518) 555-0100',
    'Address: 10 Main St, Glens Falls, NY 12801',
    'Hours: Mon-Fri 9am-3pm',
  ]);
  assert.doesNotMatch(
    entryLines(sampleListing, 0, false).join('\n'),
    /Cost|Who can get help|Verified|Checked online|Not yet checked|example\.org/i,
  );
  assert.equal(
    entryLines({ ...sampleListing, status: 'Temporarily closed' }, 0, false)[0],
    'River Food Pantry (Temporarily closed)',
  );
  assert.equal(
    entryLines({ ...sampleListing, status: 'Seasonal' }, 0, false)[0],
    'River Food Pantry (Seasonal)',
  );
  assert.equal(
    entryLines({ ...sampleListing, status: undefined }, 0, false)[0],
    'River Food Pantry',
  );
  assert.equal(
    entryLines({ ...sampleListing, status: '' }, 0, false)[0],
    'River Food Pantry',
  );
  assert.deepEqual(
    entryLines({
      id: 'partial-1',
      name: 'Phone Support Line',
      status: 'Active',
      phone: '(518) 555-0111',
      address: '',
      hours: 'Daily 8am-5pm',
    }, 0, false),
    ['Phone Support Line', 'Phone: (518) 555-0111', 'Hours: Daily 8am-5pm'],
  );
  assert.deepEqual(
    entryLines({
      id: 'name-only-1',
      name: 'Name Only Program',
      status: 'Active',
      phone: '',
      address: '',
      hours: '',
    }, 0, false),
    ['Name Only Program'],
  );
  assert.deepEqual(
    entryLines({ ...sampleListing, status: '   ', phone: '   ', address: '\t ', hours: ' \n ' }, 0, false),
    ['River Food Pantry'],
  );
  assert.deepEqual(
    entryLines({ name: '  Trimmed Clinic  ', status: 'Active', phone: ' (518) 555-0188 ', address: '', hours: '' }, 0, false),
    ['Trimmed Clinic', 'Phone: (518) 555-0188'],
  );
  assert.deepEqual(
    entryLines({ name: undefined, status: 'Active', phone: '(518) 555-0188', address: '', hours: '' }, 0, false),
    ['Phone: (518) 555-0188'],
  );
  assert.deepEqual(
    entryLines({ name: '', status: 'Temporarily closed', phone: '', address: '', hours: '' }, 0, false),
    ['Temporarily closed'],
  );
  assert.deepEqual(entryLines(null, 0, false), []);
  assert.deepEqual(entryLines(undefined, 0, true), []);

  assert.deepEqual(entryLines(sampleListing, 0, true), ['Contact 1', '(518) 555-0100']);
  assert.deepEqual(
    entryLines({
      ...dvListing,
      hours: '24 hours',
      eligibility: 'Survivors',
      status: 'Temporarily closed',
      website: 'javascript:alert(1)',
    }, 1, false),
    ['Contact 2', '(518) 793-9496'],
  );
  assert.deepEqual(entryLines({ ...sampleListing, phone: '' }, 0, true), ['Contact 1', 'Call 211 for a number']);
  assert.deepEqual(entryLines({ ...dvListing, phone: '   ' }, 0, false), ['Contact 1', 'Call 211 for a number']);

  const ordered = defaultOrder([{ name: '211 Help' }, { name: 'Alpha' }, { name: '1115 Waiver' }]);
  assert.deepEqual(ordered.map(x => x.name), ['Alpha', '211 Help', '1115 Waiver']);
});

test('url-state.js parses URLs cleanly, scrubs sensitive params and resists prototype keys', () => {
  const localHelp = parseDirectoryUrl('/', '', '#local-help');
  assert.equal(localHelp.state.category, DV);
  assert.equal(localHelp.cleanUrl, '/');
  assert.equal(localHelp.quickExit, true);

  const dvParam = parseDirectoryUrl('/', '?category=Domestic+Violence&county=Warren', '');
  assert.equal(dvParam.state.category, DV);
  assert.equal(dvParam.state.county, 'Warren');
  assert.equal(dvParam.cleanUrl, '/?county=Warren');
  assert.equal(dvParam.quickExit, true);

  const legacy = parseDirectoryUrl('/', '?q=food&cat=Food&walkIn=1&phoneOnline=yes&accepting=1&start=constructor', '');
  assert.equal(legacy.state.q, 'food');
  assert.equal(legacy.state.category, 'Food');
  assert.equal(legacy.state.walkIn, undefined);
  assert.equal(legacy.state.phoneOnline, undefined);
  assert.equal(legacy.state.accepting, undefined);
  assert.equal(legacy.state.start, '');
  assert.equal(legacy.cleanUrl, '/?start=constructor');
  assert.equal(legacy.quickExit, false);

  assert.equal(filterUrl({ ...initialState(), category: DV, county: 'Saratoga', q: 'secret' }), '/?county=Saratoga');
  assert.equal(drawnKey({ ...initialState(), county: 'Warren' }), 'scroll:?county=Warren');
  assert.deepEqual(sharedListIds('?list=pantry-1,../bad,h-abc123,OK_BAD'), ['pantry-1', 'h-abc123']);
  assert.equal(singleListingId('/listing/h-abc123'), 'h-abc123');
  assert.equal(singleListingId('/listing/not valid'), null);
  assert.deepEqual(clearFilters({ q: 'keep', category: 'Food', county: 'Warren' }), {
    q: 'keep', category: 'Food', county: '', plan: '', cost: '', age: '', start: '', late: '',
  });
});

test('search-ui.js filter matching, prototype-key safety and urgent/ordinary note splitting', () => {
  const state = initialState();
  assert.equal(filtersActive(state), false);
  assert.equal(matchesFilters(sampleListing, state, false, { matchesAccess: globalThis.SADKSearch.matchesAccess, accessDay: '2026-12-25' }), true);

  // Prototype-key start values must never throw or match.
  assert.equal(matchesFilters(sampleListing, { ...state, start: 'constructor' }, false, { matchesAccess: globalThis.SADKSearch.matchesAccess }), false);
  assert.equal(matchesFilters(sampleListing, { ...state, start: 'toString' }, false, { matchesAccess: globalThis.SADKSearch.matchesAccess }), false);
  assert.equal(matchesFilters(sampleListing, { ...state, start: 'food' }, false, { matchesAccess: globalThis.SADKSearch.matchesAccess }), true);
  assert.equal(matchesFilters(sampleListing, { ...state, late: '1' }, false, { matchesAccess: null }), false);

  assert.equal(filterValueLabel('category', DV), 'Local help');
  assert.equal(filterValueLabel('late', '1'), 'Evening or 24-hour help');
  assert.equal(filterValueLabel('county', 'Warren'), 'Warren County');
  assert.equal(filterValueLabel('plan', UNSPECIFIED_PLAN), PLAN_UNLISTED_LABEL);
  assert.equal(filterValueLabel('cost', 'Sliding scale'), COST_LABELS['Sliding scale']);
  assert.equal(filterValueLabel('cost', 'constructor'), 'constructor');

  assert.equal(wishesLine({ q: 'free food glens falls' }, { places: ['Glens Falls'], lowCost: true }),
    ' Places in or serving Glens Falls come first. Free and low-cost places come next.');

  const split = splitNotes(
    'beat me',
    {
      urgentNotes: [{
        kind: 'dv',
        text: 'Not safe at home? Call (518) 793-9496. Search Learn for \u201csafety plan\u201d.',
        lang: 'en',
        related_learn: 'safety-planning',
      }],
      noteDetails: [
        { kind: 'dv', text: 'Not safe at home? Call (518) 793-9496. Search Learn for \u201csafety plan\u201d.', lang: 'en', related_learn: 'safety-planning' },
        { kind: 'ordinary', text: 'DSS = Department of Social Services.', lang: 'en' },
      ],
      related_learn: ['safety-planning', 'winter-heat'],
    },
    () => ({ safety: true, urgentNotes: [{ kind: 'dv', text: 'Fallback DV', lang: 'en' }] })
  );
  assert.equal(split.safety, true);
  assert.equal(split.urgent.length, 1);
  assert.equal(split.urgent[0].text, 'Not safe at home? Call (518) 793-9496.');
  assert.equal(split.ordinary.length, 1);
  assert.equal(split.ordinary[0].text, 'DSS = Department of Social Services.');
  assert.deepEqual(split.guides.map(g => g.id), ['safety-planning', 'winter-heat']);
});

test('search.js handles prototype-chain query words and town names safely', () => {
  const words = JSON.parse(readFileSync('public/content/words.json', 'utf8'));
  const listings = [
    { ...sampleListing, town: 'Glens Falls', description: 'Food pantry', tags: [] },
    { ...sampleListing, id: 'away-1', name: 'Other Pantry', town: 'constructor', description: 'Food pantry', tags: [] },
  ];
  const engine = globalThis.SADKSearch.create(listings, words, { towns: REGION.townCounty, counties: REGION.counties });
  for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    const r = engine.search(key);
    assert.ok(Array.isArray(r.results), key);
    assert.equal(r.safety, false, key);
  }
  // Town named "constructor" is outside the region, so Glens Falls ranks ahead on tie.
  const food = engine.search('food pantry');
  assert.equal(food.results[0].id, 'pantry-1');
});

test('safety.js matches words.json English strings, scopes safety flag, auto-activates and scrubs public sessionStorage on leave', () => {
  const words = JSON.parse(readFileSync('public/content/words.json', 'utf8'));
  const safetyCode = readFileSync('public/js/safety.js', 'utf8');

  // 1. Minimal headless window (like test/search.test.js) must not throw.
  const minimalWindow = { addEventListener() {} };
  runInNewContext(safetyCode, { window: minimalWindow });
  const crisis = minimalWindow.SADKSafety.detectInput('suicidal');
  assert.equal(crisis.safety, false);
  assert.equal(crisis.urgentNotes[0].text, words.entries.find(e => e.kind === 'crisis' && !e.lang).note);

  const overdose = minimalWindow.SADKSafety.detectInput('narcan');
  assert.equal(overdose.safety, false);
  assert.equal(overdose.urgentNotes[0].kind, 'overdose');

  const dv = minimalWindow.SADKSafety.detectInput('beat me');
  assert.equal(dv.safety, true);
  const wordsDvNote = words.entries.find(e => e.kind === 'dv' && !e.lang).note.replace(/ Search Learn for \u201c[^\u201d]+\u201d\.$/, '');
  assert.equal(dv.urgentNotes[0].text, wordsDvNote);

  assert.equal(minimalWindow.SADKSafety.detectInput('child abuse').safety, true);
  assert.equal(minimalWindow.SADKSafety.detectInput('elder abuse').safety, true);

  // 2. Auto-activation on /emergency and /request?id=h-..., and sessionStorage scrubbing on leave().
  function runPage(pathname, search) {
    const store = new Map([
      ['handout-ids', '["h-1"]'],
      ['last-list', '/?county=Warren'],
      ['scroll:?county=Warren', '{"shown":24,"y":100}'],
      ['sadk-public-temp', '1'],
      ['sadk-admin-draft', 'keep-admin'],
      ['sadk-draft-1', 'keep-draft'],
    ]);
    const sessionStorage = {
      get length() { return store.size; },
      key(i) { return Array.from(store.keys())[i]; },
      removeItem(k) { store.delete(k); },
      getItem(k) { return store.get(k) || null; },
      setItem(k, v) { store.set(k, String(v)); },
    };
    const classes = new Set();
    let replacedUrl = null;
    const body = {
      children: [],
      firstChild: null,
      textContent: '',
      className: '',
      classList: {
        toggle(c, on) { if (on) classes.add(c); else classes.delete(c); },
      },
      insertBefore(node) { this.children.unshift(node); this.firstChild = this.children[0]; },
      appendChild(node) { this.children.push(node); },
    };
    const document = {
      title: 'Test',
      body,
      querySelector() { return null; },
      createElement(tag) {
        return { tagName: tag.toUpperCase(), hidden: false, children: [], appendChild(c) { this.children.push(c); }, addEventListener() {} };
      },
    };
    const location = { pathname, search, origin: 'https://example.test', replace(u) { replacedUrl = u; } };
    const win = { document, location, sessionStorage, addEventListener() {} };
    runInNewContext(safetyCode, { window: win, document, location, sessionStorage, URLSearchParams });
    return { win, classes, store, getReplaced: () => replacedUrl };
  }

  assert.equal(runPage('/emergency', '').classes.has('has-quick-exit'), true);
  assert.equal(runPage('/emergency.html', '').classes.has('has-quick-exit'), true);
  assert.equal(runPage('/request', '?type=correction&id=h-abc123').classes.has('has-quick-exit'), true);
  assert.equal(runPage('/request.html', '?id=h-999').classes.has('has-quick-exit'), true);
  assert.equal(runPage('/request', '?type=correction&id=pantry-1').classes.has('has-quick-exit'), false);
  assert.equal(runPage('/about', '').classes.has('has-quick-exit'), false);

  const leaving = runPage('/emergency', '');
  leaving.win.SADKSafety.leave();
  assert.equal(leaving.getReplaced(), 'https://www.weather.gov/');
  assert.deepEqual(Array.from(leaving.store.keys()).sort(), ['sadk-admin-draft', 'sadk-draft-1']);
});

test('directory modules have zero circular imports, follow older-phone syntax and keep SW CORE in sync', () => {
  const files = [
    'public/js/directory.js',
    'public/js/directory/dom.js',
    'public/js/directory/format.js',
    'public/js/directory/url-state.js',
    'public/js/directory/search-ui.js',
    'public/js/directory/cards.js',
    'public/js/directory/handout.js',
    'public/js/directory/events.js',
  ];
  const graph = new Map();
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /\?\.|\?\?|\breplaceChildren\b|\bObject\.hasOwn\b|\binnerHTML\b/, file);
    assert.doesNotMatch(src, /private_notes|privateNotes|visibility|retired/, file);
    const deps = [];
    const dir = file.slice(0, file.lastIndexOf('/'));
    for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const rel = m[1];
      const normalized = rel.startsWith('./') ? dir + '/' + rel.slice(2) : rel;
      deps.push(normalized);
    }
    graph.set(file, deps);
  }
  const visiting = new Set();
  const visited = new Set();
  function walk(node) {
    assert.ok(!visiting.has(node), 'Circular import involving ' + node);
    if (visited.has(node)) return;
    visiting.add(node);
    for (const dep of graph.get(node) || []) walk(dep);
    visiting.delete(node);
    visited.add(node);
  }
  for (const file of files) walk(file);

  const sw = readFileSync('public/sw.js', 'utf8');
  assert.match(sw, /const CACHE = 'adk-help-v14';/);
  for (const file of files.slice(1)) {
    const path = file.replace(/^public/, '');
    assert.ok(sw.includes(`'${path}'`), 'sw.js CORE missing ' + path);
  }
});

test('apply-region.mjs adds rel="noopener noreferrer" to HTTPS fallback link only', () => {
  const rendered = renderPage(readFileSync('public/index.html', 'utf8'), 'index.html', REGION);
  assert.match(rendered, /<a href="tel:211">211<\/a>/);
  assert.doesNotMatch(rendered, /<a href="tel:211"[^>]*rel=/);
  assert.match(rendered, /<a href="https:\/\/www\.211neny\.org\/" rel="noopener noreferrer">211neny\.org<\/a>/);
});

test('learn.js works in minimal VM sandbox, preserves self-forget status and syncs quick exit', async () => {
  const learnCode = readFileSync('public/js/learn.js', 'utf8');
  const fixture = {
    updated: '2026-12-25',
    sections: [
      {
        id: 'safety-section',
        title: 'Safety',
        entries: [
          {
            id: 'use-this-site-safely',
            q: 'How can I use this site safely?',
            a: ['Tips for using this site safely.'],
            safety: true,
            action: 'forget-device',
            related_answers: ['other-answer'],
          },
          {
            id: 'other-answer',
            q: 'Another answer',
            a: ['Ordinary details.'],
          },
        ],
      },
    ],
  };

  function makeHarness(withExtras) {
    const nodes = new Map();
    const winEvents = {};
    const replaced = [];
    const quickExitCalls = [];
    let forgetCalls = 0;
    let resolveForget = null;

    function walk(root, pred, out = []) {
      for (const c of root.children || []) {
        if (pred(c)) out.push(c);
        walk(c, pred, out);
      }
      return out;
    }

    function element(tag) {
      const listeners = {};
      const node = {
        tagName: tag.toUpperCase(),
        children: [],
        value: '',
        hidden: false,
        open: false,
        textContent: '',
        setAttribute(key, value) {
          this[key] = value;
          if (key === 'id') nodes.set(value, this);
        },
        getAttribute(key) { return Object.prototype.hasOwnProperty.call(this, key) ? this[key] : null; },
        removeAttribute(key) { delete this[key]; },
        get firstChild() { return this.children[0]; },
        appendChild(child) {
          this.children = this.children.filter(c => c !== child);
          this.children.push(child);
          child.parent = this;
        },
        removeChild(child) { this.children = this.children.filter(c => c !== child); },
        insertBefore(child) { this.children.unshift(child); child.parent = this; },
        addEventListener(name, fn) { (listeners[name] = listeners[name] || []).push(fn); },
        dispatch(name, ev) { (listeners[name] || []).forEach(fn => fn(ev || {})); },
        querySelectorAll(sel) {
          if (sel === '.learn-section') return walk(this, c => c.class === 'learn-section');
          if (sel === 'details.qa:not([hidden])') return walk(this, c => c.tagName === 'DETAILS' && !c.hidden);
          return [];
        },
        querySelector(sel) {
          if (sel === 'details.qa[data-safety][open]:not([hidden])') {
            return walk(this, c => c.tagName === 'DETAILS' && Object.prototype.hasOwnProperty.call(c, 'data-safety') && c.open && !c.hidden)[0] || null;
          }
          return this.children.find(c => c.tagName === sel.toUpperCase()) || null;
        },
        closest(sel) { return this.class === sel.slice(1) ? this : (this.parent ? this.parent.closest(sel) : null); },
        scrollIntoView() { this.scrolled = true; },
        focus() { this.focused = true; },
      };
      if (withExtras) {
        node.hasAttribute = function (k) { return Object.prototype.hasOwnProperty.call(this, k); };
      }
      return node;
    }

    for (const key of ['list', 'toc', 'count', 'search', 'search-form']) nodes.set('learn-' + key, element('div'));
    const document = { getElementById: id => nodes.get(id), createElement: element, createTextNode: text => ({ text }) };
    const location = withExtras ? { pathname: '/learn', search: '', hash: '#sec-0' } : { hash: '#sec-0' };
    const win = {
      addEventListener(name, cb) { (winEvents[name] = winEvents[name] || []).push(cb); },
      dispatchEvent(ev) { (winEvents[ev.type] || []).forEach(cb => cb(ev)); },
    };
    const ctx = {
      URL,
      document,
      location,
      window: win,
      setTimeout,
      clearTimeout,
      fetch: async () => ({ ok: true, json: () => fixture }),
    };
    if (withExtras) {
      ctx.history = { replaceState(_s, _t, u) { replaced.push(u); location.hash = ''; } };
      win.SADKSafety = {
        show(on) { quickExitCalls.push(on); },
        detectInput(text) { return { safety: /beat me/i.test(text), urgentNotes: [] }; },
        forgetThisDevice() {
          forgetCalls++;
          win.dispatchEvent({ type: 'sadk-forget' });
          return new Promise(resolve => { resolveForget = resolve; });
        },
      };
    }
    runInNewContext(learnCode, ctx);
    return { nodes, winEvents, location, replaced, quickExitCalls, getForgetCalls: () => forgetCalls, finishForget: r => resolveForget(r), walk };
  }

  // 1. Minimal VM sandbox (no history, no location.pathname, no SADKSafety, no hasAttribute).
  const minimal = makeHarness(false);
  await new Promise(resolve => setImmediate(resolve));
  const heading = minimal.nodes.get('section-0-h');
  assert.equal(heading.tabindex, '-1');
  assert.equal(heading.focused, true);

  // 2. Full safety + selfForgetting + aria-disabled + hash scrubbing + related-answers class.
  const full = makeHarness(true);
  await new Promise(resolve => setImmediate(resolve));
  const safely = full.nodes.get('use-this-site-safely');
  const relatedUl = full.walk(safely, c => c.tagName === 'UL' && c.class === 'related-answers')[0];
  assert.ok(relatedUl, 'related answers ul should have .related-answers class');

  // Opening safety answer by hash scrubs the hash.
  full.location.hash = '#use-this-site-safely';
  full.winEvents.hashchange.forEach(fn => fn());
  assert.equal(safely.open, true);
  assert.deepEqual(full.replaced, ['/learn']);

  // Clicking "Remove saved directory data" keeps #use-this-site-safely open, uses aria-disabled guard, and reports status.
  const forgetBtn = full.walk(safely, c => c.tagName === 'BUTTON')[0];
  const forgetStatus = full.walk(safely, c => c.tagName === 'P' && c.role === 'status')[0];
  forgetBtn.dispatch('click');
  assert.equal(safely.open, true);
  assert.equal(forgetBtn.getAttribute('aria-disabled'), 'true');
  // Second click while busy is ignored.
  forgetBtn.dispatch('click');
  assert.equal(full.getForgetCalls(), 1);
  full.finishForget({ ok: true, partial: false, errors: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(forgetStatus.textContent, /Finished removing saved directory data/);
  assert.equal(forgetBtn.getAttribute('aria-disabled'), null);

  // Remote sadk-forget from another tab DOES collapse #use-this-site-safely.
  full.winEvents['sadk-forget'].forEach(fn => fn({ type: 'sadk-forget' }));
  assert.equal(safely.open, false);

  // Searching sensitive terms with 0 matches still syncs Quick Exit on.
  full.nodes.get('learn-search').value = 'beat me';
  full.nodes.get('learn-search-form').dispatch('submit', { preventDefault() {} });
  assert.equal(full.quickExitCalls[full.quickExitCalls.length - 1], true);
});
