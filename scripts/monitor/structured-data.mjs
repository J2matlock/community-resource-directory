// JSON-LD is untrusted data. Never run scripts, expand remote contexts or
// follow @id references. Only inspect top-level entities and @graph members.
import { isRestrictedListing } from '../../src/lib/listing-rules.js';
import { normalizeAddress, normalizeDomain, normalizeName, normalizePhone, safeRecord } from './dedup-and-score.mjs';

const limits = { maxBytes: 256 * 1024, maxDepth: 16, maxEntities: 100 };
const organizations = new Set(['Organization', 'LocalBusiness', 'MedicalClinic', 'MedicalOrganization',
  'Hospital', 'Dentist', 'GovernmentOffice', 'SocialService']);
const list = value => Array.isArray(value) ? value : [value];
const types = node => list(node?.['@type']).filter(v => typeof v === 'string').map(v => v.split(/[/#:]/).at(-1));
const personal = node => types(node).some(t => /^(?:Person|Patient|Employee|Staff|Physician|IndividualPhysician)$/i.test(t))
  || Boolean(node?.givenName || node?.familyName || node?.jobTitle || node?.worksFor);
const staffKey = /^(?:employees?|staff|founders?|members?|patients?|author|director|alumni|contactPoint)$/i;

function bounded(node, depth, budget) {
  if (depth < 0 || --budget.nodes < 0) return false;
  if (!node || typeof node !== 'object') return true;
  return Object.values(node).every(value => bounded(value, depth - 1, budget));
}

function withoutPeople(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.filter(item => !personal(item)).map(withoutPeople);
  return Object.fromEntries(Object.entries(node).filter(([key, value]) => !staffKey.test(key) && !personal(value))
    .map(([key, value]) => [key, withoutPeople(value)]));
}

function collect(node, out, budget) {
  if (Array.isArray(node)) {
    for (const item of node) collect(item, out, budget);
    return;
  }
  if (!node || typeof node !== 'object' || --budget.entities < 0 || personal(node)) return;
  const { '@graph': graph, ...entity } = node;
  if (graph) collect(graph, out, budget);
  // Screen the complete entity, including fields we will discard.
  if (entity['@type'] && safeRecord(entity)) out.push(withoutPeople(entity));
}

export function extractJsonLd(html, options = {}) {
  if (typeof html !== 'string' || html.length > 4 * 1024 * 1024) return [];
  const cap = key => Number.isSafeInteger(options[key]) ? Math.min(limits[key], options[key]) : limits[key];
  const budget = { nodes: 8192, entities: cap('maxEntities') };
  const out = [];
  let bytes = 0, scripts = 0;
  const tags = /<!--[\s\S]*?-->|<script\b([^<>]*)>/gi;
  const end = /<\/script\s*>/gi;
  let tag;
  while ((tag = tags.exec(html))) {
    if (tag[1] === undefined) continue;
    const start = tags.lastIndex;
    end.lastIndex = start;
    const close = end.exec(html);
    if (!close) break;
    tags.lastIndex = end.lastIndex;
    if (!/(?:^|\s)type\s*=\s*["']?application\/ld\+json(?=["';\s]|$)/i.test(tag[1])) continue;
    const raw = html.slice(start, close.index);
    bytes += Buffer.byteLength(raw);
    if (bytes > cap('maxBytes') || ++scripts > 64) return [];
    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    if (!bounded(data, cap('maxDepth'), budget)) return [];
    collect(data, out, budget);
    // A partial graph could turn an ambiguous match into an apparent singleton.
    if (budget.entities < 0) return [];
  }
  return out;
}

export function organizationEntities(input) {
  let entities;
  if (typeof input === 'string') entities = extractJsonLd(input);
  else {
    const budget = { nodes: 8192, entities: limits.maxEntities };
    if (!bounded(input, limits.maxDepth, budget)) return [];
    entities = [];
    collect(input, entities, budget);
    if (budget.entities < 0) return [];
  }
  return entities.filter(entity => types(entity).some(type => organizations.has(type)));
}

// Names are required when supplied. A shared website alone cannot identify
// which of several offices the directory means.
export function matchOrganization(entities, listing) {
  if (isRestrictedListing(listing)) return;
  const names = [listing.name, listing.organization].map(normalizeName).filter(Boolean);
  const domain = normalizeDomain(listing.website);
  const matches = [];
  for (const entity of organizationEntities(entities)) {
    const labels = [entity.name, entity.legalName, ...list(entity.alternateName)]
      .filter(n => typeof n === 'string').map(normalizeName).filter(Boolean);
    const nameMatch = labels.some(n => names.includes(n));
    const siteMatch = domain && normalizeDomain(entity.url) === domain;
    const street = normalizeAddress(entity.address?.streetAddress);
    const place = normalizeAddress(entity.address?.addressLocality);
    const address = normalizeAddress(listing.address);
    const addressMatch = street && (address === street || address.startsWith(street + ' '));
    const phone = normalizePhone(listing.phone);
    const phoneMatch = phone && normalizePhone(entity.telephone) === phone;
    if (place && listing.town && place !== normalizeAddress(listing.town)) continue;
    if (!nameMatch && (labels.length && names.length || !siteMatch && !addressMatch && !phoneMatch)) continue;
    const score = (nameMatch ? 4 : 0) + (addressMatch ? 3 : 0) + (phoneMatch ? 2 : 0) + (siteMatch ? 1 : 0);
    matches.push({ entity, score });
  }
  matches.sort((a, b) => b.score - a.score);
  if (matches.length && matches[0].score !== matches[1]?.score) return matches[0].entity;
}

const days = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const dayWord = /(?:mo(?:n(?:day)?)?|tu(?:e(?:s(?:day)?)?)?|we(?:d(?:nesday)?)?|th(?:u(?:r(?:s(?:day)?)?)?)?|fr(?:i(?:day)?)?|sa(?:t(?:urday)?)?|su(?:n(?:day)?)?|m|f)\b\.?/i.source;
const separator = /\s*(?:[-–—]|to\b|through\b|thru\b)\s*/i.source;
const dayGroup = new RegExp(String.raw`^(weekdays?\b|weekends?\b|daily\b|every day\b|${dayWord}(?:(?:${separator}|\s*(?:,|&|and\b)\s*)${dayWord})*)`, 'i');
const clock = /(?:noon|midnight|(?:[01]?\d|2[0-4])(?::[0-5]\d(?::00)?)?(?:\s*[ap]\.?m\.?)?)/.source;
const interval = new RegExp(String.raw`^(${clock})${separator}(${clock})(?![\w:])`, 'i');

function dayNumbers(raw) {
  if (typeof raw !== 'string' || raw.length > 150) return [];
  const name = String(raw || '').trim().replace(/^https?:\/\/schema\.org\//i, '').toLowerCase();
  if (/^weekdays?$/.test(name)) return [0, 1, 2, 3, 4];
  if (/^weekends?$/.test(name)) return [5, 6];
  if (/^(daily|every day)$/.test(name)) return [0, 1, 2, 3, 4, 5, 6];
  if (name.match(dayGroup)?.[0] !== name) return [];
  const result = [];
  const index = s => days.findIndex(day => day.toLowerCase().startsWith(s.replace(/\./g, '').slice(0, 2)));
  for (const span of name.split(/\s*(?:,|&|\band\b)\s*/)) {
    const range = span.split(new RegExp(separator, 'i'));
    if (range.length > 2) return [];
    const [start, last = start] = range.map(index);
    if (start < 0 || last < 0) return [];
    for (let i = start; ; i = (i + 1) % 7) {
      result.push(i);
      if (i === last) break;
    }
  }
  return result;
}

function minutes(value) {
  const text = String(value).replace(/[.\s]/g, '').toLowerCase();
  if (text === 'noon') return 720;
  if (text === 'midnight') return 0;
  const match = text.match(/^([01]?\d|2[0-4])(?::([0-5]\d)(?::00)?)?([ap]m)?$/);
  if (!match) return NaN;
  const [, h, m, meridian] = match;
  const hour = Number(h);
  if (meridian && (hour < 1 || hour > 12)) return NaN;
  return (meridian ? hour % 12 + (meridian === 'pm' ? 12 : 0) : hour) * 60 + Number(m || 0);
}

function addInterval(out, weekday, from, to, informal = false) {
  let start = minutes(from), end = minutes(to);
  if (!weekday.length || !(start < 1440 && end <= 1440)) return false;
  // In prose "9-5" and "1-5 pm" use a shared or implied meridian.
  // JSON-LD specifications with opens/closes use explicit 24-hour times.
  if (informal && !/[a-z]/i.test(from) && start > 0 && start < 720 && end > 720 && end - start > 720) start += 720;
  if (informal && !/[a-z]/i.test(to) && end > 0 && end < 720 && end < start && start < 1440 && end + 720 > start) end += 720;
  if (start === end) return start === 0;
  for (const day of weekday) {
    out.push({ day: days[day], opens: start, closes: end > start ? end : 1440 });
    if (end < start && end) out.push({ day: days[(day + 1) % 7], opens: 0, closes: end });
  }
  return true;
}

function canonical(intervals) {
  const out = [];
  intervals.sort((a, b) => days.indexOf(a.day) - days.indexOf(b.day) || a.opens - b.opens);
  for (const item of intervals) {
    const last = out.at(-1);
    if (last?.day === item.day && last.closes >= item.opens) last.closes = Math.max(last.closes, item.closes);
    else out.push(item);
  }
  return out;
}

// Consume whole weekday/time blocks, including split shifts and closed days.
// Never accept just the first part of a broken multi-day schedule.
export function schedulePrefix(input, { allowClosed = false } = {}) {
  if (typeof input !== 'string') return;
  const text = input.trim().slice(0, 1024);
  const intervals = [];
  let pos = 0, weekdays, end = 0;
  if (/^24\/7\b/.test(text)) {
    addInterval(intervals, dayNumbers('daily'), '00:00', '24:00');
    return { hours: '24/7', intervals, rest: text.slice(4) };
  }
  while (pos < text.length) {
    const day = text.slice(pos).match(dayGroup)?.[0];
    if (day) {
      weekdays = dayNumbers(day);
      pos += day.length;
      pos += text.slice(pos).match(/^[\s:|,–—-]*/)[0].length;
    }
    if (!weekdays?.length) return;
    const special = text.slice(pos).match(/^(?:closed|(?:open )?24 hours?)\b/i);
    const times = text.slice(pos).match(interval);
    if (special) {
      if (!/^closed/i.test(special[0])) addInterval(intervals, weekdays, '0', '24');
      pos += special[0].length;
    } else if (times && addInterval(intervals, weekdays, times[1], times[2],
      !/^\d\d:\d\d$/.test(times[1]) || !/^\d\d:\d\d$/.test(times[2]))) {
      pos += times[0].length;
    } else return;
    end = pos;
    const between = text.slice(pos).match(/^(?:\.(?=\s))?[\s;,|/&]*(?:and\s+)?/i)[0];
    pos += between.length;
    if (!between || (!dayGroup.test(text.slice(pos)) && !interval.test(text.slice(pos)))) break;
  }
  if (!end || end > 500 || (!allowClosed && !intervals.length)) return;
  return { hours: text.slice(0, end).replace(/\s*[|\n]+\s*(?=\d|closed|noon|midnight)/gi, ' ')
    .replace(/\s*[;|\n]+\s*/g, '; ').replace(/\s+/g, ' '),
    intervals: canonical(intervals), rest: text.slice(end) };
}

// Canonical schedule = sorted weekday intervals in local minutes since
// midnight. The exclusive end can be 1440. An empty result means no claim.
export function normalizeOpeningHours(input) {
  if (input?.openingHoursSpecification || input?.openingHours) {
    input = input.openingHoursSpecification || input.openingHours;
  }
  const items = list(input);
  if (items.length > 64) return [];
  const intervals = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const parsed = item.length <= 1024 && schedulePrefix(item.replace(/^(?:open(?:ing)? )?hours\s*:\s*/i, ''), { allowClosed: true });
      if (!parsed || !/^[\s;,.]*$/.test(parsed.rest)) return [];
      intervals.push(...parsed.intervals);
    } else if (item && !item.validFrom && !item.validThrough) {
      const group = list(item.dayOfWeek).map(dayNumbers);
      if (group.some(days => !days.length) || !addInterval(intervals, group.flat(), item.opens, item.closes)) return [];
    } else return [];
  }
  return canonical(intervals);
}

const hhmm = n => [Math.floor(n / 60), n % 60].map(i => String(i).padStart(2, '0')).join(':');
export function sameHours(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
  const schedule = normalizeOpeningHours(a);
  return schedule.length > 0 && JSON.stringify(schedule) === JSON.stringify(normalizeOpeningHours(b));
}

function displayHours(schedule) {
  const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const blocks = [];
  for (const [i, day] of days.entries()) {
    const text = schedule.filter(item => item.day === day).map(item => hhmm(item.opens) + '–' + hhmm(item.closes)).join(', ');
    if (!text) continue;
    const last = blocks.at(-1);
    if (last?.text === text && last.to === i - 1) last.to = i;
    else blocks.push({ from: i, to: i, text });
  }
  return blocks.map(({ from, to, text }) => labels[from] + (to === from ? '' : '–' + labels[to]) + ' ' + text).join('; ');
}

export function extractOrganizationClaims(entity, listing) {
  const entities = listing ? [matchOrganization(entity, listing)] : organizationEntities(entity);
  const org = entities.length === 1 && entities[0];
  if (!org) return {};
  const claims = {};
  const phones = new Set(list(org.telephone).filter(v => typeof v === 'string' && v.length <= 50 &&
      /^(?:tel:)?[+().\d\s-]+(?:(?:x|ext\.?)\s*\d+)?$/i.test(v))
    .map(normalizePhone).filter(Boolean));
  if (phones.size === 1 && !phones.has(normalizePhone(org.faxNumber))) claims.phone = [...phones][0];
  const hours = displayHours(normalizeOpeningHours(org.openingHoursSpecification || org.openingHours));
  if (hours && hours.length <= 500) claims.hours = hours;
  return claims;
}
