// Offline checks. link-check separately compares references with live D1.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { COUNTIES, classifySensitiveListing, isHttpUrl } from '../src/lib/listing-rules.js';
import { BARRIERS, unsafeStoredText } from '../src/validate.js';

// 0001 creates an empty managed categories table. Keep the known public
// names independent of the files being checked so typos can't validate themselves.
const categories = new Set([
  'Adult Education and GED', 'Affordable and Senior Apartments', 'Case Management', 'Child Care',
  'Clothing', 'Crisis Help', 'Dental', 'Developmental Pediatrics', 'Disability Services',
  'Domestic Violence', 'Employment', 'Food', 'Furniture and Appliances', 'Home Care', 'Home Repair',
  'Hospice and Caregiver Support', 'Hospitals', 'Housing and Shelter', 'IDs and Documents',
  'Legal Help', 'Libraries and Computers', 'Medical', 'Mental Health', 'Navigation and Advocacy',
  'Ophthalmology', 'Optometrists', 'Pet Help', 'Pregnancy and Young Children',
  'Rent, Utility and Emergency Help', 'Senior Centers and Social', 'Senior Living and Nursing Homes',
  'Social Services', 'Substance Use and Recovery', 'Transportation', 'Urgent Care', 'Veterans', 'Youth Programs',
]);
const required = ['learn.json', 'needs.json', 'help.json', 'words.json', 'facts.json'];
const guidesId = 'life-situation-guides';
const CALENDAR_TRIGGERS = new Set(['jan-1', 'jan-4-2027', 'feb-gis', 'oct-1', 'nov-heap']);
const officialOrgs = new Set([
  '988lifeline.org', 'emedny.org', '211neny.org', 'lasnny.org', 'snc523.org',
  'councilforprevention.org', 'preventioncouncil.org',
]);

function isoDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
}

function officialUrl(value) {
  if (typeof value !== 'string' || !safeUrl(value)) return false;
  const url = new URL(value);
  return !url.port && (url.hostname.endsWith('.gov') || officialOrgs.has(url.hostname.replace(/^www\./, '')));
}
const phrases = {
  crisis: ['suicide', 'suicidal', 'kill myself', 'quiero morir', 'no quiero vivir', 'suicidio'],
  dv: ['beat me', 'me pega', 'me amenaza', 'tengo miedo', 'controla mi teléfono'],
  overdose: ['overdose', 'narcan'], 'child-abuse': ['child abuse'], 'elder-abuse': ['elder abuse'],
};

function safeUrl(value) {
  if (!/^https:\/\/[a-z\d]/i.test(value) || /[\s\\<>"\x00-\x1f]|%(?![a-f\d]{2})|%0[ad]/i.test(value) || !isHttpUrl(value)) return false;
  const labels = new URL(value).hostname.split('.');
  return labels.length > 1 && labels.every(label => /^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(label));
}

// JSON.parse keeps only the last occurrence. Once syntax is known valid,
// track object scopes and decode escaped keys before comparing them.
function duplicateKeys(raw, errors) {
  const stack = [];
  for (const token of raw.matchAll(/"(?:\\.|[^"\\])*"(?:\s*:)?|[{}]/g)) {
    const [s] = token;
    if (s === '{') stack.push(new Set());
    else if (s === '}') stack.pop();
    else if (s.endsWith(':')) {
      const key = JSON.parse(s.slice(0, -1));
      if (stack.at(-1).has(key)) errors.push('line ' + raw.slice(0, token.index).split('\n').length + ': duplicate JSON key');
      stack.at(-1).add(key);
    }
  }
}

export function validateContent(file, raw, learnIds, indexed) {
  const errors = [];
  let data;
  try { data = JSON.parse(raw); }
  catch (e) { return ['invalid JSON ' + (e.message.match(/line \d+ column \d+|position \d+/)?.[0] || 'near end of input')]; }
  duplicateKeys(raw, errors);
  const object = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!object(data)) return ['expected a JSON object'];
  const string = v => typeof v === 'string' && v.trim().length > 0;
  const seen = new Map();
  function unique(key, value, path) {
    if (!string(value)) return;
    const id = key + ':' + value.trim().toLowerCase();
    if (seen.has(id)) errors.push(path + ': duplicate ' + key + ' (also at ' + seen.get(id) + ')');
    seen.set(id, path);
  }
  function list(values, path, visit, allowEmpty = false) {
    if (!Array.isArray(values) || (!allowEmpty && !values.length)) {
      errors.push(path + ': expected ' + (allowEmpty ? 'an' : 'a nonempty') + ' array');
      return;
    }
    values.forEach((value, i) => visit(value, path + '[' + i + ']'));
  }
  function strings(values, path, allowEmpty = false) {
    list(values, path, (v, p) => { if (!string(v)) errors.push(p + ': expected text'); }, allowEmpty);
  }
  function items(values, path, fields, visit) {
    list(values, path, (item, p) => {
      if (!object(item)) return errors.push(p + ': expected an object');
      for (const k of fields) if (!string(item[k])) errors.push(p + '.' + k + ': missing text');
      visit?.(item, p);
    });
  }
  function inspect(v, path, dv = false) {
    if (Array.isArray(v)) return v.forEach((x, i) => inspect(x, path + '[' + i + ']', dv));
    if (object(v)) {
      dv ||= v.kind === 'dv' || v.safety === true || classifySensitiveListing(v) ||
        v.related_categories?.includes?.('Domestic Violence') || v.categories?.includes?.('Domestic Violence') ||
        /wellspring/i.test(v.name) || /^dv-/.test(v.id) || /domestic violence/i.test(v.label);
      for (const [key, value] of Object.entries(v)) {
        const p = path + '.' + key;
        if (['id', 'key', 'listing_id', 'public_id'].includes(key)) {
          if (!string(value) || !/^[a-z0-9][a-z0-9-]*$/.test(value) || (key.endsWith('_id') && value.length > 80)) errors.push(p + ': invalid identifier');
          unique(key, value, p);
        }
        if (key === 'related_categories' || key === 'categories') {
          list(value, p, (cat, at) => {
            // Older copies also use Eye Care as a search synonym.
            if (!categories.has(cat) && !(file === 'words.json' && key === 'categories' && cat === 'Eye Care')) {
              const label = typeof cat === 'string' && /^[a-z ,&-]{1,80}$/i.test(cat) ? JSON.stringify(cat) : '(invalid name)';
              errors.push(at + ': unknown category ' + label);
            }
          }, key === 'categories');
        }
        if (/(?:^|_)(?:url|href)$/i.test(key)) {
          if (value === '' && ['volunteer_url', 'wishlist_url'].includes(key)) continue;
          if (!string(value) || !safeUrl(value)) errors.push(p + ': invalid or unsafe URL');
        }
        inspect(value, p, dv);
      }
    } else if (typeof v === 'string') {
      if (/\b(?:javascript|vbscript|file|data|ftp)\s*:/i.test(v) || [...v.matchAll(/\bhttps?:\S*/gi)].some(([u]) => !safeUrl(u))) {
        errors.push(path + ': prohibited or malformed URL');
      }
      let text = v;
      if (/^https?:/i.test(v)) {
        try {
          text = decodeURIComponent(v);
          if (dv) text = text.replace(/[-_+/]/g, ' ');
        }
        catch { errors.push(path + ': malformed URL encoding'); }
      }
      // The public state financial assistance mailbox is a published contact.
      if (file === 'learn.json') text = text.replace(/\bHFAL@health\.ny\.gov\b/g, '');
      if (/[^\s@]+@[^\s@]+\.[a-z]{2,}|\b(?:MRN|DOB|SSN)\s*[:#]?\s*\d/i.test(text)) errors.push(path + ': possible personal information or email');
      // The existing safety advice describes confidentiality, not a place.
      const unsafe = unsafeStoredText(text.replace('keep shelter locations private for safety', 'protect confidentiality'), { dv });
      if (unsafe) errors.push(path + ': ' + unsafe);
    }
  }
  inspect(data, '$');
  if (file !== 'words.json' && !isoDate(data.updated)) errors.push('updated: expected YYYY-MM-DD');
  const sources = (v, p) => items(v, p, ['label', 'url']);
  function answer(id, path) {
    if (!string(id) || (learnIds && !learnIds.has(id))) errors.push(path + ': missing Learn answer');
  }
  if (file === 'facts.json') {
    items(data.facts, 'facts', ['id', 'label', 'value', 'source_name', 'source_url'], (fact, p) => {
      if (!isoDate(fact.as_of)) errors.push(p + '.as_of: expected YYYY-MM-DD');
      if (!Number.isSafeInteger(fact.review_cycle_days) || fact.review_cycle_days < 1) errors.push(p + '.review_cycle_days: expected positive integer');
      if (!officialUrl(fact.source_url)) errors.push(p + '.source_url: expected official HTTPS source');
      // Keep prose self-contained for offline use. Compare the published copies
      // without treating phone punctuation as a difference.
      function checkCopy(index, id, path, { equiv72h = false } = {}) {
        if (!index || !string(fact.value)) return;
        const normalize = s => {
          let out = s
            .replace(/\b1[-.\s]?\((\d{3})\)[-.\s]?(\d{3})[-.\s]?(\d{4})\b/g, '$1-$2-$3')
            .replace(/\b1-(\d{3})-(\d{3})-(\d{4})\b/g, '$1-$2-$3')
            .replace(/\((\d{3})\)\s*(\d{3})[-.\s]?(\d{4})/g, '$1-$2-$3');
          if (equiv72h) out = out.replace(/\b72 hours\b/gi, '3 days');
          return out;
        };
        const prose = index.get(id);
        if (!prose || !normalize(prose).includes(normalize(fact.value))) errors.push(path + ': missing canonical fact in published text');
      }
      list(fact.learn_ids, p + '.learn_ids', (id, path) => {
        answer(id, path);
        checkCopy(indexed?.learn, id, path);
      });
      if (fact.needs_ids !== undefined) list(fact.needs_ids, p + '.needs_ids', (id, path) => {
        if (!string(id)) errors.push(path + ': expected gap id');
        else if (indexed?.needs) {
          if (!indexed.needs.has(id)) errors.push(path + ': unknown needs.json gap id');
          else checkCopy(indexed.needs, id, path);
        }
      });
      if (fact.words_ids !== undefined) list(fact.words_ids, p + '.words_ids', (phrase, path) => {
        if (!string(phrase)) errors.push(path + ': expected search phrase');
        else if (indexed?.words) {
          if (!indexed.words.has(phrase)) errors.push(path + ': unknown words.json match phrase');
          else checkCopy(indexed.words, phrase, path, { equiv72h: fact.id === 'medicaid-transport' });
        }
      });
      if (fact.calendar_trigger !== undefined) {
        const checkTrigger = (trigger, tp) => {
          if (!string(trigger)) errors.push(tp + ': expected text');
          else if (!CALENDAR_TRIGGERS.has(trigger)) {
            const label = /^[a-z0-9-]{1,40}$/.test(trigger) ? JSON.stringify(trigger) : '(invalid trigger)';
            errors.push(tp + ': unknown trigger ' + label);
          }
        };
        if (typeof fact.calendar_trigger === 'string') checkTrigger(fact.calendar_trigger, p + '.calendar_trigger');
        else list(fact.calendar_trigger, p + '.calendar_trigger', checkTrigger);
      }
    });
  } else if (file === 'learn.json') {
    const ids = new Set();
    const links = [];
    let hasGuides = false;
    items(data.sections, 'sections', ['id', 'title'], (section, p) => {
      if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(section.id) || /^sec(?:tion)?-\d+$/.test(section.id)) errors.push(p + '.id: expected stable slug');
      const guide = section.id === guidesId;
      if (guide) hasGuides = true;
      items(section.entries, p + '.entries', ['id', 'q', 'keywords'], (e, at) => {
        ids.add(e.id);
        if (!Array.isArray(e.related_categories)) errors.push(at + ': missing related_categories');
        list(e.related_answers, at + '.related_answers', (id, path) => {
          if (id === e.id) errors.push(path + ': self link');
          links.push({ id, path });
        });
        if (!isoDate(e.review?.as_of)) errors.push(at + '.review.as_of: expected YYYY-MM-DD');
        if (!['batch', 'item'].includes(e.review?.granularity) || (guide && e.review.granularity !== 'item')) {
          errors.push(at + '.review.granularity: expected ' + (guide ? 'item' : 'batch or item'));
        }
        if (guide || e.quick_steps !== undefined) {
          strings(e.quick_steps, at + '.quick_steps');
          if (e.quick_steps?.length < 3 || e.quick_steps?.length > 5) errors.push(at + '.quick_steps: expected 3–5 steps');
        }
        strings(e.a, at + '.a');
        sources(e.sources, at + '.sources');
        if (Array.isArray(e.sources)) {
          const urls = new Set();
          for (const s of e.sources) {
            if (guide && !officialUrl(s?.url)) errors.push(at + '.sources: expected official HTTPS source');
            else if (string(s?.url) && safeUrl(s.url)) urls.add(new URL(s.url).href.split('#')[0]);
          }
          if (urls.size < 5) errors.push(at + '.sources: expected at least five distinct ' + (guide ? 'official ' : '') + 'sources');
        }
        if (Array.isArray(e.a)) indexed?.learn.set(e.id, e.a.concat(e.quick_steps || []).join(' '));
      });
    });
    if (!hasGuides) errors.push('sections: missing Life-Situation Guides');
    for (const { id, path } of links) if (!ids.has(id)) errors.push(path + ': missing Learn answer');
    for (const id of ids) learnIds?.add(id);
  } else if (file === 'needs.json') {
    function related(entry, path) {
      if (!Array.isArray(entry?.related_categories)) errors.push(path + ': missing related_categories');
      answer(entry?.related_learn, path + '.related_learn');
      if (entry?.related_guides !== undefined) list(entry.related_guides, path + '.related_guides', answer);
    }
    if (!object(data.barriers)) errors.push('barriers: expected an object');
    else {
      for (const [key] of BARRIERS) related(data.barriers[key], 'barriers.' + key);
      if (Object.keys(data.barriers).length !== BARRIERS.length) errors.push('barriers: keys must match the form');
    }
    if (!string(data.disclaimer)) errors.push('disclaimer: missing text');
    if (!isoDate(data.as_of)) errors.push('as_of: expected YYYY-MM-DD');
    if (!string(data.intro)) errors.push('intro: missing text');
    sources(data.intro_sources, 'intro_sources');
    items(data.gaps, 'gaps', ['id', 'title', 'summary'], (g, p) => {
      related(g, p);
      strings(g.paragraphs, p + '.paragraphs');
      if (Array.isArray(g.paragraphs)) indexed?.needs.set(g.id, g.paragraphs.join(' '));
      strings(g.what_would_help, p + '.what_would_help');
      sources(g.sources, p + '.sources');
      if (Array.isArray(g.sources)) {
        const urls = new Set();
        for (const s of g.sources) {
          if (string(s?.url) && safeUrl(s.url)) urls.add(new URL(s.url).href.split('#')[0]);
        }
        if (urls.size < 5) errors.push(p + '.sources: expected at least five distinct sources');
      }
    });
  } else if (file === 'help.json') {
    function filters(org, path) {
      if (org.related_learn !== undefined) answer(org.related_learn, path + '.related_learn');
      strings(org.towns, path + '.towns', true);
      strings(org.topics, path + '.topics');
      list(org.county, path + '.county', (c, p) => { if (!COUNTIES.includes(c)) errors.push(p + ': unknown county'); });
    }
    items(data.orgs, 'orgs', ['id', 'name', 'what_it_funds', 'donate_url'], filters);
    items(data.no_online_page, 'no_online_page', ['id', 'name', 'how'], filters);
  } else if (file === 'words.json') {
    if (!string(data.about)) errors.push('about: missing text');
    for (const key of ['filler', 'weak_words', 'not_typos', 'cost_words', 'specialist_words']) strings(data[key], key);
    const matches = new Map();
    items(data.entries, 'entries', [], (e, p) => {
      if (e.related_learn !== undefined) answer(e.related_learn, p + '.related_learn');
      strings(e.match, p + '.match');
      if (!Array.isArray(e.categories)) errors.push(p + '.categories: expected an array');
      if (e.note !== undefined && !string(e.note)) errors.push(p + '.note: expected text');
      if (e.also !== undefined) strings(e.also, p + '.also');
      if (Array.isArray(e.match)) for (const phrase of e.match) {
        unique('phrase', phrase, p);
        matches.set(phrase, e);
        indexed?.words?.set(phrase, typeof e.note === 'string' ? e.note : '');
      }
    });
    for (const [kind, words] of Object.entries(phrases)) for (const word of words) {
      const e = matches.get(word);
      if (e?.kind !== kind || e.urgent !== true || !string(e.note) ||
          (kind === 'crisis' && (!/\b988\b/.test(e.note) || !e.categories?.includes?.('Crisis Help'))) ||
          (kind === 'dv' && (e.safety !== true || !/\b911\b/.test(e.note) || !e.categories?.includes?.('Domestic Violence')))) {
        errors.push('entries: missing urgent ' + kind + ' guidance for "' + word + '"');
      }
    }
  } else errors.push('unknown content file, add a schema check');
  return errors;
}

export function checkContent(dir = 'public/content') {
  const files = new Set([...required, ...readdirSync(dir).filter(f => f.endsWith('.json'))]);
  const errors = [];
  const learnIds = new Set();
  const indexed = { learn: new Map(), needs: new Map(), words: new Map() };
  for (const file of files) {
    const path = join(dir, file);
    let raw;
    try { raw = readFileSync(path, 'utf8'); }
    catch (error) { errors.push(path + ': ' + error.code); continue; }
    for (const issue of validateContent(file, raw, learnIds, indexed)) errors.push(path + ': ' + issue);
  }
  return { count: files.size, errors };
}

function addDays(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDays(later, earlier) {
  return Math.round((Date.parse(`${later}T12:00:00Z`) - Date.parse(`${earlier}T12:00:00Z`)) / 86400000);
}

function inMonthDayWindow(mmdd, start, end) {
  return start <= end ? mmdd >= start && mmdd <= end : mmdd >= start || mmdd <= end;
}

export const SEASONAL_WINDOWS = [
  { trigger: 'jan-1', start: '12-15', end: '01-31', label: 'Jan 1 COLA / SSI / SSDI / minimum-wage annual transitions' },
  { trigger: 'jan-4-2027', start: '12-15', end: '01-15', label: 'Emergency HEAP winter opening window (scheduled Jan 4, 2027)' },
  { trigger: 'feb-gis', start: '01-15', end: '03-31', label: 'Jan–Mar FPL & NY DOH Medicaid GIS income/resource updates' },
  { trigger: 'oct-1', start: '09-15', end: '11-15', label: 'Oct 1 Federal FY SNAP COLA & Medicare Open Enrollment window' },
  { trigger: 'nov-heap', start: '10-15', end: '04-15', label: 'Winter heating season (Regular HEAP, HEFPA Nov 1–Apr 15, Code Blue)' },
];

export function activeCalendarTriggers(today) {
  const mmdd = String(today || '').slice(5);
  return SEASONAL_WINDOWS.filter(w => inMonthDayWindow(mmdd, w.start, w.end)).map(w => w.trigger);
}

export function calendarReport(dir = 'public/content', today = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date())) {
  const read = (file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const facts = read('facts.json').facts;
  const learn = read('learn.json');
  const help = read('help.json');

  const soonCutoff = addDays(today, 30);
  const overdueFacts = [];
  const dueSoonFacts = [];
  for (const f of facts) {
    const due = addDays(f.as_of, f.review_cycle_days);
    const entry = { id: f.id, as_of: f.as_of, review_cycle_days: f.review_cycle_days, due, trigger: f.calendar_trigger || '' };
    if (due <= today) overdueFacts.push(entry);
    else if (due <= soonCutoff) dueSoonFacts.push(entry);
  }

  const mmdd = today.slice(5);
  const activeWindows = SEASONAL_WINDOWS.filter(w => inMonthDayWindow(mmdd, w.start, w.end)).map(w => ({
    ...w,
    facts: facts.filter(f => (Array.isArray(f.calendar_trigger) ? f.calendar_trigger : [f.calendar_trigger]).includes(w.trigger)).map(f => f.id),
  }));

  const archiveEntries = [];
  let archiveCount = 0;
  const learnDates = [];
  const learnBuckets = { within30: 0, days31to90: 0, days91to180: 0, over180: 0 };
  for (const s of learn.sections) {
    for (const e of s.entries) {
      const age = diffDays(today, e.review.as_of);
      learnDates.push({ id: e.id, as_of: e.review.as_of, granularity: e.review.granularity, age });
      if (age <= 30) learnBuckets.within30++;
      else if (age <= 90) learnBuckets.days31to90++;
      else if (age <= 180) learnBuckets.days91to180++;
      else learnBuckets.over180++;
      const archives = e.sources.filter(src => new URL(src.url).hostname.replace(/^www\./, '') === 'web.archive.org');
      if (archives.length) {
        archiveCount += archives.length;
        archiveEntries.push({ id: e.id, count: archives.length });
      }
    }
  }
  learnDates.sort((a, b) => b.age - a.age || a.id.localeCompare(b.id));

  const currentYear = Number(today.slice(0, 4));
  const pastYearSlugs = [];
  for (const org of [...help.orgs, ...help.no_online_page]) {
    for (const key of ['donate_url', 'volunteer_url', 'wishlist_url']) {
      if (!org[key]) continue;
      const years = [...org[key].matchAll(/(?:^|[^0-9])(20\d{2})(?:[^0-9]|$)/g)]
        .map(m => Number(m[1])).filter(y => y < currentYear);
      if (years.length) pastYearSlugs.push({ id: org.id, name: org.name, field: key, years: [...new Set(years)], url: org[key] });
    }
  }

  return {
    today, overdueFacts, dueSoonFacts, activeWindows,
    archiveCount, archiveEntries, pastYearSlugs,
    learnReview: {
      total: learnDates.length,
      oldest: learnDates[0] ?? null,
      newest: learnDates.at(-1) ?? null,
      buckets: learnBuckets,
    },
  };
}

function formatCalendarReport(r) {
  const lines = [`Content Calendar & Freshness Report (as of ${r.today})`, ''];
  lines.push(`Facts overdue (${r.overdueFacts.length}):`);
  if (!r.overdueFacts.length) lines.push('  - none');
  for (const f of r.overdueFacts) lines.push(`  - ${f.id}: due ${f.due} (as_of ${f.as_of}, ${f.review_cycle_days}d cycle${f.trigger ? `, trigger ${f.trigger}` : ''})`);
  lines.push(`Facts due within 30 days (${r.dueSoonFacts.length}):`);
  if (!r.dueSoonFacts.length) lines.push('  - none');
  for (const f of r.dueSoonFacts) lines.push(`  - ${f.id}: due ${f.due} (as_of ${f.as_of}, ${f.review_cycle_days}d cycle${f.trigger ? `, trigger ${f.trigger}` : ''})`);
  lines.push('', `Active NY seasonal windows (${r.activeWindows.length}):`);
  if (!r.activeWindows.length) lines.push('  - none');
  for (const w of r.activeWindows) lines.push(`  - [${w.trigger}] ${w.label}${w.facts.length ? ` -> facts: ${w.facts.join(', ')}` : ''}`);
  lines.push('', `Learn web.archive.org sources: ${r.archiveCount} across ${r.archiveEntries.length} answer(s)`);
  for (const a of r.archiveEntries) lines.push(`  - ${a.id}: ${a.count}`);
  lines.push('', `Help.json past-year campaign/file slugs (${r.pastYearSlugs.length}):`);
  if (!r.pastYearSlugs.length) lines.push('  - none');
  for (const p of r.pastYearSlugs) lines.push(`  - ${p.id} (${p.field}, ${p.years.join(',')}): ${p.url}`);
  const lr = r.learnReview;
  lines.push('', `Learn review.as_of age (${lr.total} answers):`);
  lines.push(`  - <=30d: ${lr.buckets.within30}, 31-90d: ${lr.buckets.days31to90}, 91-180d: ${lr.buckets.days91to180}, >180d: ${lr.buckets.over180}`);
  if (lr.oldest) lines.push(`  - Oldest: ${lr.oldest.id} (${lr.oldest.as_of}, ${lr.oldest.age}d old, ${lr.oldest.granularity})`);
  if (lr.newest) lines.push(`  - Newest: ${lr.newest.id} (${lr.newest.as_of}, ${lr.newest.age}d old, ${lr.newest.granularity})`);
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { count, errors } = checkContent();
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Content check passed (' + count + ' files, including crisis guidance).');
    if (process.argv.includes('--calendar')) {
      const idx = process.argv.indexOf('--today');
      const today = idx !== -1 && isoDate(process.argv[idx + 1]) ? process.argv[idx + 1] : undefined;
      console.log('\n' + formatCalendarReport(calendarReport('public/content', today)));
    }
  }
}
