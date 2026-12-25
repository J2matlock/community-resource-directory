// Shared rules for listing data: field lists, managed values, formatting and
// checks. Used by the import scripts now and by the Worker's tests later.
// Holds no listing data.

import { isSensitiveCategoryName } from './category-registry.js';
import { REGION } from '../region.js';
import { INTERNAL_TERMS } from '../local/internal-terms.js';

export const COUNTIES = [...REGION.counties, 'Regional'];
export const AGE_GROUPS = ['Children', 'Youth 16–24', 'Adults', 'Seniors'];
export const COSTS = ['Free', 'Sliding scale', 'Insurance', 'Uninsured OK', 'Private pay'];
export const STATUSES = ['Active', 'Temporarily closed', 'Seasonal'];
export const VISIBILITIES = ['Public', 'Internal'];

export const INTAKE_METHODS = ['walk_in', 'phone', 'online', 'referral_required', 'appointment_only', 'drop_in'];
export const ACCEPTING_STATUSES = ['accepting', 'waitlist', 'not_accepting', 'unknown'];
export const SERVICE_MODES = ['in_person', 'telehealth', 'mobile', 'home_visit', 'phone_only'];

export const PUBLIC_ACCESS_FIELDS = [
  'intake_method', 'accepting_status', 'accepting_as_of', 'service_modes', 'transit_access',
  'what_to_bring', 'languages', 'accessibility', 'location_type',
];
export const JSON_COLUMNS = [
  'tags', 'serves_counties', 'age_groups', 'cost', 'medicaid_plans', 'sources',
  'intake_method', 'service_modes', 'languages',
];

// Fields that may be shown publicly. Everything else stays admin-only.
export const PUBLIC_FIELDS = [
  'id', 'name', 'organization', 'category', 'tags', 'phone', 'fax', 'email', 'website',
  'address', 'town', 'serves_counties', 'hours', 'eligibility', 'age_groups', 'cost',
  'medicaid_plans', 'medicaid_notes', 'description', 'status', 'review_by', 'last_verified',
  'last_checked_online', 'sources', 'is_sensitive', 'public_id', ...PUBLIC_ACCESS_FIELDS,
];
export const RESEARCH_FIELDS = [
  'name', 'organization', 'category', 'description', 'phone', 'fax', 'email', 'website',
  'address', 'town', 'hours', 'eligibility', 'age_groups', 'cost', 'medicaid_plans',
  'medicaid_notes', 'serves_counties', 'status', 'review_by', 'tags', 'sources',
  'intake_method', 'service_modes', 'languages', 'accepting_status', 'accepting_as_of',
  'accessibility', 'transit_access', 'what_to_bring', 'location_type',
];
export const PRIVATE_FIELDS = ['private_notes', 'visibility', 'retired', 'organization_key', 'last_monitored_at'];
export const ALL_FIELDS = [...PUBLIC_FIELDS, ...PRIVATE_FIELDS];

const TOWN_COUNTY = REGION.townCounty;
export const KNOWN_TOWNS = REGION.towns;
const OUT_OF_AREA_TOWNS = REGION.outOfAreaTowns;

// Listing sources as plain text, one per line ("url | label | date"), for
// history rows, the export and the admin form.
export function sourcesText(sources) {
  return (Array.isArray(sources) ? sources : [])
    .map((s) => [s && s.url, s && s.label, s && s.seen].filter(Boolean).join(' | '))
    .join('\n');
}

export function countyForTown(town) {
  return Object.hasOwn(TOWN_COUNTY, town) ? TOWN_COUNTY[town] : null;
}

// Finds the town in a free-text address. Longest names first so
// "South Glens Falls" wins over "Glens Falls".
export function findTown(address) {
  if (!address) return '';
  const all = [...KNOWN_TOWNS, ...OUT_OF_AREA_TOWNS].sort((a, b) => b.length - a.length);
  for (const t of all) {
    if (new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(address)) return t;
  }
  return '';
}

export function isOutOfArea(town) {
  return OUT_OF_AREA_TOWNS.includes(town);
}

// "(518) 555-1234", "(518) 555-1234 x12", "(855) 222-8350". Returns null when
// the input can't be read as a US number. Short codes like 211 pass through.
export function formatPhone(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (/^(211|311|511|911|988)$/.test(s)) return s;
  const ext = s.match(/(?:x|ext\.?|extension)\s*(\d{1,6})\s*$/i);
  const main = ext ? s.slice(0, ext.index) : s;
  let digits = main.replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  if (digits.length !== 10) return null;
  const out = `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  return ext ? `${out} x${ext[1]}` : out;
}

export const PHONE_PATTERN = /^(\(\d{3}\) \d{3}-\d{4}( x\d{1,6})?|211|311|511|911|988)$/;

export function slugify(name) {
  return String(name)
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

export function splitList(raw) {
  return String(raw || '')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Text that should never appear in a public field: emails or phone numbers
// next to a person's name, "direct line", call scripts, internal tips.
export const PRIVATE_TEXT_PATTERNS = [
  { name: 'direct line', re: /\bdirect (line|contact|email)\b/i },
  { name: 'cell number', re: /\bcell\b\s*:?\s*\(?\d{3}/i },
  { name: 'ask for a named person', re: /\b[Aa]sk for [A-Z][a-z]+\b/ },
  { name: 'contact is a named person', re: /\bcontact (is|:)\s*[A-Z][a-z]+\b/i },
  { name: 'say you are from', re: /\bsay you are from\b/i },
  ...INTERNAL_TERMS.map((re) => ({ name: 'internal reference', re })),
  { name: 'call script placeholder', re: /\[(your|veteran'?s)[^\]]*\]|\[X+(\/X+)*\]/i },
  { name: 'social security reference', re: /\blast four of (his|her|their) social\b/i },
  { name: 'date of birth', re: /\b(DOB|date of birth)\b/i },
  { name: 'SSN-shaped number', re: /\b\d{3}-\d{2}-\d{4}\b/ },
];

export function privateTextHits(text) {
  if (!text) return [];
  return PRIVATE_TEXT_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
}

export function isHttpUrl(s) {
  try {
    const u = new URL(s);
    return !u.username && !u.password && (u.protocol === 'https:' || u.protocol === 'http:');
  } catch {
    return false;
  }
}

export const DONATION_URL_PATTERN = /donat|paypal|gofund|givebutter|donorbox|actblue|venmo|\/giv(e|ing)\b/i;

export function isDonationUrl(rawUrl) {
  let url = String(rawUrl);
  if (/%25[0-9a-f]{2}/i.test(url)) return true;
  for (let i = 0; i < 3; i++) {
    if (DONATION_URL_PATTERN.test(url)) return true;
    if (!url.includes('%')) return false;
    try { url = decodeURIComponent(url); } catch { return true; }
  }
  return DONATION_URL_PATTERN.test(url) || /%[a-f0-9]{2}/i.test(url);
}

export const EMAIL_PATTERN = /^[^\s@<>"?&#:;,%\\]+@[^\s@<>"?&#:;,%\\]+\.[a-z]{2,}$/i;

export function classifySensitiveListing(record, categoryFlags) {
  if (!record || typeof record !== 'object') return false;
  const flags = categoryFlags instanceof Map ? categoryFlags.get(record.category)
    : Array.isArray(categoryFlags) || typeof categoryFlags === 'string' ? categoryFlags
    : categoryFlags && typeof categoryFlags === 'object' ? categoryFlags[record.category]
    : undefined;
  if (record.is_sensitive === 1 || record.is_sensitive === true || isSensitiveCategoryName(record) ||
      (flags !== undefined && isSensitiveCategoryName({ ...record, behavior_flags: flags }))) return true;
  const { name, organization, category, description, tags } = record;
  let words = tags;
  if (typeof tags === 'string' && tags.trimStart().startsWith('[')) {
    try { words = JSON.parse(tags); } catch { /* screen the raw text */ }
  }
  if (Array.isArray(words)) words = words.filter((tag) => typeof tag === 'string').join(' ');
  const text = [name, organization, category, description, record.eligibility, record.transit_access,
    record.what_to_bring, record.accessibility, record.private_notes, typeof words === 'string' ? words : ''].join(' ');
  return /domestic[\s-]+(?:violence|abuse)|\b(?:DV|IPV)\b|intimate[\s-]+partner|relationship[\s-]+abuse/i.test(text);
}

const FALSY_SENSITIVE_FLAGS = new Set([undefined, null, '', 0, false, '0', 'false']);

/** Fail-closed classifier for whether a listing row must be excluded from automated research or public alias leaks. */
export function isRestrictedListing(row, categoryFlags) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return true;
  if (row.retired === 1 || row.retired === true || row.retired === '1' || row.retired === 'true') return true;
  if (row.visibility !== undefined && row.visibility !== '' && row.visibility !== 'Public') return true;
  if (!FALSY_SENSITIVE_FLAGS.has(row.is_sensitive)) return true;
  if ([row.id, row.public_id, row.listing_id].some((v) => typeof v === 'string' && /^h-/i.test(v))) return true;
  return classifySensitiveListing(row, categoryFlags);
}
