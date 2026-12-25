// Checks and cleans listing input from the admin panel before it is saved.
// Returns { value, errors, warnings }. Errors block the save; warnings block
// it until the owner confirms ("Save anyway").

import { REGION } from './region.js';
import {
  COUNTIES, AGE_GROUPS, COSTS, STATUSES, VISIBILITIES, INTAKE_METHODS, ACCEPTING_STATUSES, SERVICE_MODES,
  formatPhone, isHttpUrl, EMAIL_PATTERN, privateTextHits, findTown, slugify, classifySensitiveListing,
} from './lib/listing-rules.js';

export class UserError extends Error {
  constructor(status, body) {
    super(typeof body === 'string' ? body : 'Request failed');
    this.status = status;
    this.body = typeof body === 'string' ? { error: body } : body;
  }
}

const TEXT_LIMITS = {
  name: 200, organization: 200, phone: 40, fax: 40, email: 200, website: 500,
  address: 300, town: 80, hours: 500, eligibility: 1000, medicaid_notes: 1000,
  description: 4000, private_notes: 10000,
  transit_access: 500, what_to_bring: 1000, accessibility: 1000, organization_key: 200, location_type: 100,
};

const PUBLIC_TEXT = ['name', 'organization', 'phone', 'fax', 'email', 'website', 'address', 'town',
  'hours', 'eligibility', 'medicaid_notes', 'description', 'transit_access', 'what_to_bring', 'accessibility', 'location_type', 'languages'];

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// A real calendar date as YYYY-MM-DD. Date.parse alone lets "2026-02-30"
// through (it rolls over to March 2), so the date is rebuilt and compared.
export function isRealDate(s) {
  if (typeof s !== 'string' || !DATE.test(s) || Number.isNaN(Date.parse(s))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// Rule 1: things that are real client details, not templates.
const MONTHS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const CLIENT_INFO = [
  { re: /\b\d{3}[ -]\d{2}[ -]\d{4}\b/, what: 'a Social Security number' },
  { re: /\b(DOB|D\.O\.B\.?|date of birth)\s*(?:is|was|[:\-])?\s*\d/i, what: 'a date of birth' },
  { re: new RegExp(`\\bborn\\s+on\\s+(?:\\d{1,4}[\\/\\-]\\d{1,2}[\\/\\-]\\d{1,4}|${MONTHS}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b)`, 'i'), what: 'a date of birth' },
  { re: /\b(MRN|medical record (no|number|#))\s*[:#]?\s*\d/i, what: 'a medical record number' },
  { re: /\b[A-Z]{2}\d{5}[A-Z]\b/i, what: 'a Medicaid ID number' },
];

const NEARBY = /\b(?:located\s+(?:in|by|at|on)|near|behind|beside|across\s+(?:the\s+(?:street|road)\s+)?from|next\s+to|opposite|around\s+the\s+corner\s+from|(?:north|south|east|west)(?:east|west)?\s+of|blocks?\s+from)\s+\S/i;
const DIRECTIONS = /\b(?:turn\s+(?:left|right)|in\s+the\s+[\w -]{1,40}\s+neighbou?rhood|on\s+the\s+(?:north|south|east|west)\s+side\s+of)\b/i;
const SHELTER_IN = /\b(?:shelter|safe[- ]?(?:house|home)|refuge)\b[^.\n]{0,40}\b(?:in|at|by|outside|downtown|within)\s+\S/i;
// Wording that gives where a shelter or safe house is.
const SHELTER_LOCATION = /\b(shelter|safe ?house|safehouse|safe ?home)\b[^.\n]{0,40}(\b(located|location|address|is at|is on|on [A-Z0-9]|at \d)|\b\d{1,5}\s+[A-Z])/i;
const STREET_ADDRESS = /\b\d{1,5}[A-Za-z]?(?:-\d{1,5}[A-Za-z]?)?\s+([A-Z][a-z]+\s+){1,3}(St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Blvd|Boulevard|Way|Pl|Place|Ct|Court|Hwy|Route|Rte|Pkwy|Parkway|Turnpike|Tpke|Cir|Circle|Ter|Terrace|Trl|Trail|Sq|Square|Bypass|Pike)\b/;
// Also wording that places a home ("the house is located on Ridge Rd", but not
// "keep your home address private") and a
// street address typed in any case ("22 maple ave"), for domestic violence text.
const HOME_LOCATION = /\b(house|home|residence|apartment)\b[^.\n]{0,30}\b(is|are) located\b/i;
// Lowercase street addresses; ambiguous English words ("court", "way", "place",
// "route", "circle", "terrace", "trail", "square", "bypass", "pike") stay
// capitalized-only in STREET_ADDRESS above.
const STREET_ANY_CASE = /\b\d{1,5}[a-z]?(?:-\d{1,5}[a-z]?)?\s+([a-z]+\s+){1,3}(st|street|ave|avenue|rd|road|drive|ln|lane|blvd|boulevard|hwy|pkwy|parkway|turnpike|tpke|cir|ter|trl|sq)\b/i;
// Route addresses in any case ("1092 state route 9", "55 county rte 4"): a house
// number, then route and a route number. "3 counties along route 9" has no route right after the number.
const ROUTE_ANY_CASE = /\b\d{1,5}[a-z]?(?:-\d{1,5}[a-z]?)?\s+((state|county|us|[a-z]{2}|old)\s+)?(route|rte)\s+\d+/i;
function shelterLocation(text) {
  const line = text.replace(/\s+/g, ' ');
  return /\b(?:shelter|safe[- ]?(?:house|home)|refuge)\s*[:–—-]\s*\S/i.test(line) ||
    (/\b(?:shelter|safe[- ]?(?:house|home)|refuge)\b/i.test(line) && Boolean(findTown(line))) ||
    NEARBY.test(line) || DIRECTIONS.test(line) || SHELTER_IN.test(line) || SHELTER_LOCATION.test(line);
}

function dvPlace(text) {
  return mapLocation(text) || shelterLocation(text) ||
    /\b(?:town|city|village|municipality)(?:\s+of\s+|\s*:\s*)\S/i.test(text) ||
    ORDINAL_ADDRESS.test(text) || STREET_ADDRESS.test(text) || STREET_ANY_CASE.test(text) ||
    ROUTE_ANY_CASE.test(text) || HOME_LOCATION.test(text);
}

export function cleanText(v, max) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const s = v
    .replace(/\r\n?/g, '\n')
    // Drop control characters except newline and tab.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  return s.length > max ? null : s;
}

function cleanList(v, allowed, field, errors, { max = 30, itemMax = 60 } = {}) {
  if (v === undefined || v === null || v === '') return [];
  if (!Array.isArray(v)) { errors[field] = 'Must be a list.'; return []; }
  const out = [];
  for (const item of v) {
    if (typeof item !== 'string') { errors[field] = 'Must be a list of words.'; return []; }
    const s = cleanText(item, itemMax);
    if (s === null) { errors[field] = `Each entry must be ${itemMax} characters or fewer.`; return []; }
    if (!s) continue;
    if (allowed && !allowed.includes(s)) { errors[field] = `"${s}" is not one of the choices.`; return []; }
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  if (out.length > max) { errors[field] = `No more than ${max} entries.`; return []; }
  return out;
}

export function decodeURIComponentSafe(s) {
  s = String(s ?? '');
  for (let i = 0; i < 3 && s.includes('%'); i++) {
    const decoded = s.replace(/(?:%[\da-f]{2})+/gi, (part) => {
      try { return decodeURIComponent(part); } catch { return part; }
    });
    if (decoded === s) break;
    s = decoded;
  }
  return s;
}

export function hasResidualEncoding(s) {
  const input = String(s ?? '');
  if (!input.includes('%')) return false;
  const decoded = decodeURIComponentSafe(input);
  if (/%(?:25)+[\da-f]{2}/i.test(decoded)) return true;
  if (!/%[\da-f]{2}/i.test(decoded)) return false;
  return decoded.replace(/(?:%[\da-f]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  }) !== decoded;
}

// A web address read as words: "/shelter/12-elm-street" -> "shelter 12 elm street".
function urlAsText(url) {
  return decodeURIComponentSafe(String(url || '')).replace(/[-_+/?&=.#]+/g, ' ');
}

export const MAP_HOSTS = /(^|\.)(maps\.google\.[a-z.]+|google\.[a-z.]+|goo\.gl|g\.co|maps\.app\.goo\.gl|openstreetmap\.org|waze\.com|bing\.com|mapquest\.com|apple\.com|here\.com)$/i;
export const STREET_WORDS = /\b\d{1,5}[a-z]?(?:-\d{1,5}[a-z]?)?\s+([a-z]+\s+){1,3}(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|way|pl|place|ct|court|hwy|route|rte|pkwy|parkway|turnpike|tpke|cir|circle|ter|terrace|trl|trail|sq|square|bypass|pike)\b/i;
const ORDINAL_ADDRESS = /\b\d{1,5}[a-z]?(?:-\d{1,5}[a-z]?)?\s+(?:[a-z]+\s+)?\d+(?:st|nd|rd|th)\s+(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|way|pl|place|ct|court|hwy|route|rte|pkwy|parkway|turnpike|tpke|cir|circle|ter|terrace|trl|trail|sq|square|bypass|pike)\b/i;
const COORDS = /[+-]?\d{1,3}\.\d+(?:\s*[,;]\s*|\s+)[+-]?\d{1,3}\.\d+|[?&](?:ll|mlat|mlon|lat|lon|lng)=/i;
const MAP_LINK = /\b(?:maps\.(?:google|apple)|maps\.app\.goo\.gl|goo\.gl\/maps|openstreetmap\.org|waze\.com|google\.[a-z.]+\/maps)\b|\/maps?\b/i;

function mapLocation(text) {
  return COORDS.test(text) || MAP_LINK.test(text);
}

function hostOf(url) {
  try {
    return isHttpUrl(url) ? new URL(url).hostname.replace(/^www\./, '').toLowerCase() : '';
  } catch {
    return '';
  }
}

// Rule 2 for sources: a DV program's sources may only be its own website or a
// government site, and never point to or name a place.
export function dvSourceAllowed(s, website) {
  if (!s || typeof s.url !== 'string' || typeof s.label !== 'string') return false;
  if (hasResidualEncoding(s.url) || hasResidualEncoding(s.label)) return false;
  const h = hostOf(s.url);
  const own = hostOf(website);
  const ownSite = Boolean(own && (h === own || h.endsWith(`.${own}`)));
  const gov = /(\.gov|\.ny\.us)$/.test(h);
  if (!ownSite && !gov) return false;
  if (MAP_HOSTS.test(h) || /[?&]q=/i.test(decodeURIComponentSafe(s.url))) return false;
  const text = `${s.label} ${urlAsText(s.url)}`;
  return !unsafeStoredText(s.label + ' ' + s.url, { dv: true }) && !STREET_WORDS.test(text);
}

// Public sources: up to 3 links that back up a listing's details, each
// {url, label, seen}. Shown on the card as "Source", so they are public text.
export function cleanSources(raw, errors, today = new Date().toISOString().slice(0, 10)) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) { errors.sources = 'Must be a list.'; return []; }
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.sources = 'Each source needs a web address.'; return []; }
    const url = cleanText(item.url, 500);
    const label = cleanText(item.label, 120);
    const seen = cleanText(item.seen, 10);
    if (url === null || label === null || seen === null) { errors.sources = 'Keep each web address under 500 characters and each label under 120.'; return []; }
    if (!url && !label) continue;
    const u = normalizeWebsite(url);
    let parsed = null;
    try { parsed = u ? new URL(u) : null; } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      errors.sources = `"${url || label}" needs a full web address starting with https://`; return [];
    }
    if (hasResidualEncoding(u) || hasResidualEncoding(label) || unsafeStoredText(u)) { errors.sources = 'Do not include private details in links.'; return []; }
    if (seen && (!isRealDate(seen) || seen > today)) { errors.sources = 'Use a date like 2026-10-11 for when you saw a source.'; return []; }
    out.push({ url: u, label, seen });
  }
  if (out.length > 3) { errors.sources = 'Up to 3 sources.'; return []; }
  return out;
}

export function normalizeWebsite(s) {
  if (!s) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`;
  return isHttpUrl(withScheme) ? withScheme : null;
}

/**
 * @param {object} input  raw JSON from the admin form
 * @param {{categories: string[], plans: string[], categoryFlags?: Map<string,string>}} lists  managed lists
 * @param {{confirmedAddress?: string}} opts  the saved address of a listing whose
 *   office address was already confirmed
 */
export function validateListing(input, lists, opts = {}) {
  const errors = {};
  const warnings = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { value: null, errors: { _form: 'Expected a listing.' }, warnings };
  }

  const v = {};
  for (const [field, max] of Object.entries(TEXT_LIMITS)) {
    const s = cleanText(input[field], max);
    if (s === null) errors[field] = `Must be text of ${max} characters or fewer.`;
    v[field] = s ?? '';
  }

  if (input.id !== undefined && (typeof input.id !== 'string' || /^h-/i.test(input.id))) errors.id = 'Invalid or reserved listing ID.';
  if (!v.name && !errors.name) errors.name = 'Name is required.';

  if (typeof input.category !== 'string' || !lists.categories.includes(input.category)) {
    errors.category = 'Choose a category from the list.';
  }
  v.category = typeof input.category === 'string' ? input.category : '';

  for (const f of ['phone', 'fax']) {
    if (!v[f] || errors[f]) continue;
    const p = formatPhone(v[f]);
    if (p === null) errors[f] = 'Use a 10-digit number like (518) 555-1234, with "x12" for an extension.';
    else v[f] = p;
  }

  if (v.email && !errors.email) {
    v.email = v.email.toLowerCase();
    if (!EMAIL_PATTERN.test(v.email)) errors.email = 'This doesn\'t look like an email address.';
  }

  if (v.website && !errors.website) {
    const w = normalizeWebsite(v.website);
    if (w === null) errors.website = 'Use a full web address starting with https://';
    else v.website = w;
  }

  if (!v.town && v.address) v.town = findTown(v.address);

  v.tags = cleanList(input.tags, null, 'tags', errors, { max: 30, itemMax: 40 }).map((t) => t.toLowerCase());
  v.serves_counties = cleanList(input.serves_counties, COUNTIES, 'serves_counties', errors);
  v.age_groups = cleanList(input.age_groups, AGE_GROUPS, 'age_groups', errors);
  v.cost = cleanList(input.cost, COSTS, 'cost', errors);
  v.medicaid_plans = cleanList(input.medicaid_plans, lists.plans, 'medicaid_plans', errors, { itemMax: 80 });

  for (const [field, choices] of [['intake_method', INTAKE_METHODS], ['service_modes', SERVICE_MODES], ['languages', null]]) {
    if (input[field] !== undefined && !Array.isArray(input[field])) errors[field] = 'Must be a list.';
    v[field] = cleanList(input[field], choices, field, errors);
  }
  v.accepting_status = input.accepting_status === undefined ? 'unknown' : input.accepting_status;
  if (!ACCEPTING_STATUSES.includes(v.accepting_status)) errors.accepting_status = 'Choose an accepting status.';

  v.status = input.status === undefined && !opts.update ? 'Active' : input.status;
  if (!STATUSES.includes(v.status)) errors.status = 'Choose a status from the list.';
  v.visibility = input.visibility === undefined && !opts.update ? 'Public' : input.visibility;
  if (!VISIBILITIES.includes(v.visibility)) errors.visibility = 'Choose Public or Internal.';

  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  for (const f of ['review_by', 'last_verified', 'last_checked_online', 'accepting_as_of']) {
    const s = input[f] ?? '';
    if (s !== '' && (!isRealDate(s) || (f !== 'review_by' && s > today))) {
      errors[f] = 'Use a date like 2027-01-31.';
      v[f] = '';
    } else {
      v[f] = s;
    }
  }

  v.sources = cleanSources(input.sources, errors, today);

  // Rule 2: domestic violence programs keep an office address only.
  if (![undefined, 0, 1, true, false].includes(input.is_sensitive)) errors.is_sensitive = 'Expected a sensitivity flag.';
  const sticky = opts.wasSensitive && input.confirm_clear_sensitive !== true;
  const isDv = sticky || classifySensitiveListing({ ...v, behavior_flags: lists.categoryFlags?.get(v.category), is_sensitive: input.is_sensitive });
  v.is_sensitive = isDv ? 1 : 0;
  const addressConfirmed = input.confirm_office_address === true ||
    (opts.confirmedAddress !== undefined && opts.confirmedAddress === v.address);
  for (const f of [...Object.keys(TEXT_LIMITS), 'tags', 'languages', 'sources']) {
    if (errors[f]) continue;
    const text = f === 'sources' ? v.sources.map((s) => `${s.label} ${s.url}`).join(' ')
      : Array.isArray(v[f]) ? v[f].join(' ') : v[f];
    const office = isDv && f === 'address' && addressConfirmed;
    const unsafe = unsafeStoredText(text, { dv: isDv && !office });
    if (unsafe) errors[f] = unsafe;
    if (isDv && f === 'website' && (MAP_HOSTS.test(hostOf(text)) || /[?&]q=/i.test(decodeURIComponentSafe(text)))) {
      errors.website = 'Do not link to a map.';
    }
    if (office && (/\b(?:shelter|safe[- ]?(?:house|home)|refuge)\b/i.test(urlAsText(text)) ||
        shelterLocation(text) || shelterLocation(urlAsText(text)) || mapLocation(decodeURIComponentSafe(text)))) {
      errors.address = 'Only an office address is allowed.';
    }
    if (isDv && ['transit_access', 'what_to_bring', 'accessibility', 'location_type'].includes(f) && STREET_WORDS.test(urlAsText(text))) {
      errors[f] = 'Only an office address in the address box is allowed.';
    }
  }
  if (isDv && v.address && !addressConfirmed) {
    errors.address = 'This looks like a domestic violence program. Only an office address may be stored, never a shelter location. Tick "This is an office address, not a shelter" to save it, or clear the address.';
  }
  if (isDv && !errors.sources && v.sources.some((s) => !dvSourceAllowed(s, v.website))) {
    errors.sources = 'On a domestic violence program, sources must be the program\'s own website or a government site, and must not point to or name a location (no map links, coordinates or street addresses).';
  }

  // Private-looking text in public fields: warn, unless the listing is Internal.
  if (v.visibility === 'Public') {
    for (const f of PUBLIC_TEXT) {
      for (const hit of privateTextHits(v[f])) {
        warnings.push(`${f.replace('_', ' ')} mentions ${hit}. Private details belong in private notes.`);
      }
    }
    for (const hit of privateTextHits(v.sources.map((s) => `${s.label} ${urlAsText(s.url)}`).join(' '))) {
      warnings.push(`sources mention ${hit}. Private details belong in private notes.`);
    }
    if (v.sources.some((s) => /[?&](utm_[a-z]+|fbclid|gclid|mc_eid)=/i.test(s.url))) {
      warnings.push('A source link has tracking tags (like utm_ or fbclid). Remove everything after the "?" if the page still loads without it.');
    }
  }

  return { value: Object.keys(errors).length ? null : v, errors, warnings };
}

// ---- "To review" answers (admin only) ----

export const REVIEW_STATUSES = {
  check: ['open', 'done', 'dismissed'],
  call: ['open', 'done', 'dismissed'],
  task: ['open', 'done', 'dismissed'],
  decision: ['open', 'yes', 'later', 'no'],
  idea: ['open', 'yes', 'later', 'no'],
  fyi: ['open', 'ok', 'change'],
  info: ['open'], // reference only (the review report); nothing to answer
};

/** Checks the owner's answer to a review item. Notes are private but still never hold client information. */
export function validateReviewAnswer(kind, input, { dv = false } = {}) {
  const allowed = REVIEW_STATUSES[kind];
  if (!allowed) return { value: null, error: 'Unknown item.' };
  const status = input?.status;
  if (typeof status !== 'string' || !allowed.includes(status)) return { value: null, error: 'Choose one of the buttons.' };
  const note = cleanText(input?.note ?? '', 2000);
  if (note === null) return { value: null, error: 'Keep the note under 2,000 characters.' };
  const unsafe = unsafeStoredText(note, { dv, anyShelter: true });
  if (unsafe) return { value: null, error: unsafe };
  return { value: { status, note }, error: null };
}

/**
 * Rules 1 and 2 for text kept anywhere (review notes, seeded review items):
 * returns why it can't be stored, or ''. `dv` also refuses street addresses.
 */
export function unsafeStoredText(text, { dv = false, anyShelter = false } = {}) {
  const raw = String(text || '');
  if (hasResidualEncoding(raw)) return 'Do not include repeatedly encoded text or links.';
  text = decodeURIComponentSafe(raw);
  const words = urlAsText(text);
  for (const c of CLIENT_INFO) {
    if (c.re.test(text) || c.re.test(words)) return `This looks like ${c.what}. Client information must never be stored.`;
  }
  // Shelter-location wording is checked whenever the item or text is about
  // domestic violence (rule 2), and always in the owner's notes (anyShelter).
  // Seeded text about a homeless shelter's public address is fine.
  const aboutDv = dv || classifySensitiveListing({ description: words }) || /\babuse|survivor/i.test(words);
  if ((anyShelter && (shelterLocation(text) || shelterLocation(words))) ||
      (aboutDv && (dvPlace(text) || dvPlace(words)))) {
    return 'Never store a domestic violence shelter\'s location, even in notes.';
  }
  return '';
}

// Apply the same checks before storage, at publication and on public reads.
export function safeEventContent(event, linkedDv = false) {
  const { title, summary, county, location_text, url } = event;
  const text = [title, summary, county, location_text, url].join(' ');
  const dv = linkedDv || classifySensitiveListing({ description: urlAsText(text) });
  return Boolean(title?.trim()) && (!url || isHttpUrl(url)) &&
    !privateTextHits(decodeURIComponentSafe(text)).length && !privateTextHits(urlAsText(text)).length &&
    !unsafeStoredText(text, { dv, anyShelter: true }) &&
    !(dv && (location_text?.trim() || county?.trim()));
}

/** True if a saved listing looks like a domestic violence program. */
export const isDvListing = classifySensitiveListing;

export function makeListingId(name, taken) {
  const slug = slugify(name) || 'listing';
  const base = (slug.startsWith('h-') || slug === 'h') ? 'listing-' + slug : slug;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}-${i}`;
  return id;
}

export function validateListName(raw) {
  const s = cleanText(raw, 80);
  if (!s) return { value: null, error: 'Enter a name of 80 characters or fewer.' };
  for (const c of CLIENT_INFO) {
    if (c.re.test(s)) return { value: null, error: `This looks like ${c.what}. Client information must never be stored.` };
  }
  return { value: s, error: null };
}

// ---- Provider request form (rule 5: untrusted input) ----

// The public form takes corrections only (owner decision, 2026-10-12): which
// listing, and what to fix. No name, contact details or other free text.
const REQUEST_TEXT = { organization: [200, true], correction: [3000, true] };

export function validateProviderRequest(input, { dv = false } = {}) {
  const errors = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: null, errors: { _form: 'Expected the form fields.' } };
  if (input.request_type !== undefined && input.request_type !== 'correction') {
    errors.request_type = 'This form is for corrections only. To ask for a new listing, email the support address on this page.';
  }
  // Only the two correction fields are kept; anything else sent is ignored and never stored.
  const v = { request_type: 'correction' };
  for (const [field, [max, required]] of Object.entries(REQUEST_TEXT)) {
    const s = cleanText(input[field], max);
    if (s === null) errors[field] = `Please keep this under ${max} characters.`;
    else if (required && !s) errors[field] = 'Please fill this in.';
    v[field] = s ?? '';
  }

  // Rule 2: a correction can name a DV program without saying so; never accept a shelter location.
  const sensitive = dv || classifySensitiveListing({ organization: v.organization, description: v.correction });
  for (const f of Object.keys(REQUEST_TEXT)) {
    if (unsafeStoredText(v[f], { dv: sensitive, anyShelter: true })) errors[f] = 'Please omit shelter locations and personal information.';
  }

  // Rule 1: client information has no place in a correction.
  for (const f of Object.keys(REQUEST_TEXT)) {
    if (CLIENT_INFO.some((c) => c.re.test(v[f]))) errors[f] = 'Please don\'t include personal details about yourself or the people you serve.';
  }
  return { value: Object.keys(errors).length ? null : v, errors };
}

// ---------- One-tap "This didn't work" reports (anonymous, tap-only) ----------
export const REPORT_REASONS = [
  ['phone', 'The phone number didn\'t work'],
  ['closed', 'Closed or moved'],
  ['full', 'Not taking new people'],
  ['hours_wrong', 'Hours are wrong'],
  ['appointment_required', 'Appointment required'],
  ['insurance_wrong', 'Insurance information is wrong'],
  ['cost_wrong', 'Cost information is wrong'],
  ['website_broken', 'Website link is broken'],
];

export function validateListingReport(input) {
  const errors = {};
  const id = input?.listing_id;
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(id)) errors.listing_id = 'Unknown listing.';
  const reason = input?.reason;
  if (!REPORT_REASONS.some(([r]) => r === reason)) errors.reason = 'Please choose one of the buttons.';
  return { value: Object.keys(errors).length ? null : { listing_id: id, reason }, errors };
}

// ---------- Anonymous barrier reports (Community needs page) ----------
// A fixed list, so totals can be shown publicly without free text.
export const BARRIERS = [
  ['transportation', 'Getting a ride or bus to appointments, work or shopping'],
  ['procedure_escort', 'No one to drive me home and stay after a procedure with anesthesia or sedation'],
  ['housing_cost', 'Rent or housing costs too much'],
  ['homeless', 'No safe place to stay / shelter full or far away'],
  ['home_repair', 'Can\'t afford home repairs or accessibility changes'],
  ['utilities', 'Heating, electric or other utility bills'],
  ['food', 'Not enough food'],
  ['child_care', 'Child care costs or no openings'],
  ['dental', 'Finding a dentist who takes my insurance'],
  ['medical', 'Finding a doctor or specialist who takes my insurance'],
  ['mental_health', 'Getting mental health care (wait times, no openings)'],
  ['substance_use', 'Getting help for alcohol or drug use'],
  ['home_care', 'Getting home care aides or help at home'],
  ['disability', 'Disability services or equipment'],
  ['paperwork', 'Applications, paperwork, IDs or benefits are too confusing'],
  ['internet_phone', 'No phone, internet or computer access'],
  ['legal', 'Legal help'],
  ['jobs', 'Finding work or job training'],
  ['isolation', 'Loneliness or no one to help'],
  ['other', 'Something else'],
];
const BARRIER_IDS = BARRIERS.map(([id]) => id);
export const BARRIER_COUNTIES = [...REGION.counties, 'Other or prefer not to say'];
export const BARRIER_REPORTERS = ['', 'For myself or my family', 'As a worker or volunteer who helps people'];


export function validateBarrierReport(input) {
  const errors = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: null, errors: { _form: 'Expected the form fields.' } };
  const v = {};
  if (!BARRIER_COUNTIES.includes(input.county)) errors.county = `Please choose a ${REGION.countyLabel.toLowerCase()}.`;
  v.county = input.county;
  const raw = input.barriers;
  if (!Array.isArray(raw) || !raw.length) errors.barriers = 'Please tick at least one barrier.';
  else if (raw.length > BARRIER_IDS.length || raw.some((b) => typeof b !== 'string' || !BARRIER_IDS.includes(b))) errors.barriers = 'Please choose from the list.';
  v.barriers = Array.isArray(raw) ? [...new Set(raw)].filter((b) => BARRIER_IDS.includes(b)) : [];
  const reporter = input.reporter ?? '';
  if (!BARRIER_REPORTERS.includes(reporter)) errors.reporter = 'Please choose from the list.';
  v.reporter = reporter;
  // No free text on this form (owner decision, 2026-10-12): any comment sent is
  // ignored and never stored.
  v.comment = '';
  return { value: Object.keys(errors).length ? null : v, errors };
}


// ---------- Site notice (owner only) ----------
// Short plain text shown under the crisis bar on every public page. Rule 1:
// the same checks as public fields, so no client details end up public.
// `today` (YYYY-MM-DD, New York) refuses a last day that has already passed,
// which would save a notice that never shows.
export function validateNotice(input, { today = '' } = {}) {
  const errors = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: null, errors: { _form: 'Expected the notice fields.' } };
  const message = cleanText(input.message, 280);
  if (message === null) errors.message = 'Please keep the notice under 280 characters.';
  else if (message.includes('\n')) errors.message = 'Please keep the notice to one line.';
  else if (message) {
    const unsafe = unsafeStoredText(message, { anyShelter: true });
    if (unsafe) errors.message = unsafe;
  }
  const level = input.level ?? 'info';
  if (!['info', 'urgent'].includes(level)) errors.level = 'Please choose from the list.';
  const endsOn = input.ends_on ?? '';
  if (typeof endsOn !== 'string' || (endsOn && !isRealDate(endsOn))) errors.ends_on = 'Please use a date like 2026-12-31.';
  else if (endsOn && today && endsOn < today && message) errors.ends_on = 'That last day has already passed, so the notice would never show. Pick today or a later date, or leave it blank.';
  const value = { message: message ?? '', level, ends_on: endsOn };
  return { value: Object.keys(errors).length ? null : value, errors };
}
