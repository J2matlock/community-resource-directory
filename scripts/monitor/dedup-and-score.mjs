import { REGION } from '../../src/region.js';
import { isHttpUrl, isRestrictedListing, privateTextHits } from '../../src/lib/listing-rules.js';
import { isDvListing, isRealDate, unsafeStoredText } from '../../src/validate.js';
import { sha256, visibleText } from './safe-fetch.mjs';

export function normalizePhone(value) {
  const digits = String(value ?? '').split(/\s*(?:ext(?:ension)?\.?|x|#)\s*=?\s*\d+/i)[0].replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return /^\d{10}$/.test(digits) ? digits : '';
}

const words = value => String(value || '').toLowerCase().normalize('NFKD').replace(/\p{Mark}/gu, '').replace(/&/g, ' and ')
  .replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
export const normalizeName = value => words(value).replace(/^the /, '')
  .replace(/ (?:incorporated|inc|pllc|llc|ltd|corp|corporation|pc)$/, '');
export const normalizeDomain = value => isHttpUrl(value) ? new URL(value).hostname.replace(/^www\./, '').replace(/\.$/, '') : '';
const suffixes = { street: 'st', road: 'rd', avenue: 'ave', boulevard: 'blvd', drive: 'dr', suite: 'ste', route: 'rt', lane: 'ln' };
export const normalizeAddress = value => words(value).split(' ').map(w => Object.hasOwn(suffixes, w) ? suffixes[w] : w).join(' ');

export function office(row, region = REGION) {
  const raw = String(row.address || '').trim();
  const zip = raw.match(/\b(\d{5})(?:-\d{4})?$/)?.[1];
  let street = normalizeAddress(raw.replace(/\b\d{5}(?:-\d{4})?$/, ''));
  const state = normalizeAddress(region.stateCode || region.state || 'NY');
  if (street.endsWith(' ' + state)) street = street.slice(0, -state.length - 1);
  const town = normalizeAddress(row.town) || Object.keys(region.townCounty || {}).map(normalizeAddress)
    .filter(t => street === t || street.endsWith(' ' + t)).sort((a, b) => b.length - a.length)[0];
  if (town && street.endsWith(' ' + town)) street = street.slice(0, -town.length - 1);
  if (street === town || street === state) street = '';
  return { row, street, town, zip, phone: normalizePhone(row.phone) };
}

function safeText(text) {
  return !isDvListing({ description: text }) && !/\b(?:shelters?|safe[ -]?(?:home|house))\b/i.test(text)
    && !unsafeStoredText(text, { anyShelter: true }) && !privateTextHits(text).length;
}

// Check keys as well as values (for example, an MRN stored as a number).
// Bound recursion and decoding and reject data we cannot completely inspect.
export function safeRecord(row) {
  if (!row || typeof row !== 'object') return false;
  function screen(key, value, depth) {
    if (depth > 24) return false;
    if (/^(?:__proto__|constructor|prototype|toString|valueOf)$/i.test(key)) return false;
    if (/^is_sensitive$/i.test(key) && isRestrictedListing({ is_sensitive: value })) return false;
    if (key.endsWith('_json') && typeof value === 'string') {
      try { if (!screen('', JSON.parse(value), depth + 1)) return false; }
      catch { return false; }
    }
    if (value && typeof value === 'object') {
      if (!Array.isArray(value) && isRestrictedListing(value)) return false;
      return safeText(key.replace(/_/g, ' ')) && Object.entries(value).every(([k, v]) => screen(k, v, depth + 1));
    }
    let text = key + ' ' + (value ?? '');
    for (let i = 0; i < 12; i++) {
      if (!safeText(text)) return false;
      const plain = (/[<&]/.test(text) ? visibleText(text) : text).replace(/\\n|[_+]/gi, ' ').replace(/\s+/g, ' ');
      if (plain !== text && !safeText(plain)) return false;
      const asWords = plain.replace(/[-/?&=.#]+/g, ' ');
      if (asWords !== plain && !safeText(asWords)) return false;
      if (!/%[0-9a-f]{2}/i.test(text)) return true;
      try { text = decodeURIComponent(text); }
      catch { return false; }
    }
    return false;
  }
  try {
    return screen('', row, 0);
  } catch { return false; } // Malformed data must not abort a dataset.
}

const MAX_CANDIDATE_BYTES = 16384;

export function stripCountyLabel(value, region = REGION) {
  if (typeof value !== 'string') return '';
  const label = typeof region?.countyLabel === 'string' ? region.countyLabel.trim() : 'County';
  const labels = [...new Set(['County', label].filter(Boolean))]
    .map(l => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`\\s+(?:${labels.join('|')})$`, 'i');
  return value.trim().replace(re, '').trim();
}

export function countyFor(county, region = REGION, state) {
  if (typeof county !== 'string') return;
  if (state !== undefined && state !== null && state !== '') {
    if (typeof state !== 'string') return;
    if (state.trim().toUpperCase() !== (region.stateCode || region.state || 'NY').toUpperCase()) return;
  }
  const target = stripCountyLabel(county, region).toLowerCase();
  if (!target) return;
  return (region.counties || []).find(c => stripCountyLabel(c, region).toLowerCase() === target);
}

function sanitizeSources(raw) {
  if (!Array.isArray(raw) || raw.length > 3) return null;
  const out = [];
  const seenUrls = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const keys = Object.keys(item);
    if (!keys.every(k => k === 'url' || k === 'label' || k === 'seen')) return null;
    if (typeof item.url !== 'string') return null;
    const url = item.url.trim();
    if (!url || url.length > 500 || !/^https:\/\//i.test(url)) return null;
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    if (seenUrls.has(parsed.href)) continue;
    let label = '';
    if (item.label !== undefined && item.label !== null) {
      if (typeof item.label !== 'string') return null;
      label = item.label.trim();
      if (label.length > 120) return null;
    }
    let seen = '';
    if (item.seen !== undefined && item.seen !== null) {
      if (typeof item.seen !== 'string') return null;
      seen = item.seen.trim();
      if (seen && !isRealDate(seen)) return null;
    }
    seenUrls.add(parsed.href);
    out.push({ url, label, seen });
  }
  return out;
}

function sanitizePayload(raw) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (typeof key !== 'string' || !key || key.length > 80) return null;
    if (key === 'sources') {
      const sources = sanitizeSources(value);
      if (sources === null) return null;
      if (sources.length) out.sources = sources;
    } else if (typeof value === 'string') {
      const limit = key === 'description' ? 4000 : 1000;
      if (value.length > limit) return null;
      out[key] = value;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      out[key] = value;
    } else if (typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      if (value.length > 50) return null;
      const cleanArr = [];
      for (const item of value) {
        if (typeof item === 'string') {
          if (item.length > 200) return null;
          cleanArr.push(item);
        } else if (typeof item === 'number' && Number.isFinite(item)) {
          cleanArr.push(item);
        } else if (typeof item === 'boolean') {
          cleanArr.push(item);
        } else {
          return null;
        }
      }
      out[key] = cleanArr;
    } else {
      return null;
    }
  }
  return out;
}

// Project public organization fields only. Never retain an entire upstream row
// (for example, a program director or an NPI authorized official).
export function candidate(row, region = REGION) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !safeRecord(row)) return;
  if (typeof row.source_kind !== 'string' || !row.source_kind.trim() || row.source_kind.length > 40) return;
  if (typeof row.name !== 'string') return;
  const name = row.name.trim();
  if (!name || name.length > 200) return;

  const payload = sanitizePayload(row.payload);
  if (!payload) return;

  const county = countyFor(row.county, region, row.state);
  const stateOk = row.state === undefined || row.state === null || row.state === ''
    || (typeof row.state === 'string' && row.state.trim().toUpperCase() === (region.stateCode || region.state || 'NY').toUpperCase());
  const allowMultiCountyOnly = !county && stateOk && row.county === ''
    && payload.multi_county_only === true && Array.isArray(payload.service_counties) && payload.service_counties.length > 0;
  if (!county && !allowMultiCountyOnly) return;

  if (row.address !== undefined && row.address !== null && typeof row.address !== 'string') return;
  const rawAddress = typeof row.address === 'string' ? row.address.trim() : '';
  if (rawAddress.length > 1000) return;
  const address = rawAddress.slice(0, 300);

  let rawWebsite = '';
  if (typeof row.website === 'string') rawWebsite = row.website.trim();
  else if (row.website && typeof row.website === 'object' && !Array.isArray(row.website) && typeof row.website.url === 'string') {
    rawWebsite = row.website.url.trim();
  }
  const website = isHttpUrl(rawWebsite) && rawWebsite.length <= 500 ? rawWebsite : '';

  const hasExternal = row.external_id !== undefined && row.external_id !== null && row.external_id !== '';
  let external = '';
  if (hasExternal) {
    if (typeof row.external_id !== 'string' && !(typeof row.external_id === 'number' && Number.isFinite(row.external_id))) return;
    external = String(row.external_id).trim().slice(0, 500);
  } else {
    external = sha256([name, county || 'regional', address].join('|'));
  }

  const category = typeof row.category === 'string' ? row.category.trim().slice(0, 500) : '';
  const phone = (typeof row.phone === 'string' || (typeof row.phone === 'number' && Number.isFinite(row.phone)))
    ? normalizePhone(row.phone) : '';

  const result = {
    source_kind: row.source_kind.trim(),
    external_id: external,
    name,
    category,
    county: county || '',
    phone,
    website,
    address,
    payload,
  };
  if (typeof row.town === 'string' && row.town.trim()) result.town = row.town.trim().slice(0, 80);
  if (typeof row.organization === 'string' && row.organization.trim()) result.organization = row.organization.trim().slice(0, 200);
  if (row.inactive === true) result.inactive = true;
  if (row.phone_verified === true) result.phone_verified = true;
  if (row.website_verified === true) result.website_verified = true;

  if (typeof row.hours === 'string' && row.hours.trim() && row.hours.trim().length <= 500) {
    payload.hours = result.hours = row.hours.trim();
  }
  if (typeof row.eligibility === 'string' && row.eligibility.trim() && row.eligibility.trim().length <= 1000) {
    payload.eligibility = result.eligibility = row.eligibility.trim();
  }
  if (typeof row.accepting_status === 'string' && row.accepting_status.trim() && row.accepting_status.trim().length <= 40) {
    payload.accepting_status = result.accepting_status = row.accepting_status.trim();
  }
  for (const key of ['intake_method', 'service_modes']) {
    if (Array.isArray(row[key])) {
      const list = row[key].filter(v => typeof v === 'string' && v.trim() && v.length <= 40).map(v => v.trim()).slice(0, 10);
      payload[key] = result[key] = list;
    }
  }
  if (row.description !== undefined && row.description !== null) {
    if (typeof row.description !== 'string') return;
    const desc = row.description.trim();
    if (desc.length > 4000) return;
    if (desc) payload.description = desc;
  }
  for (const [key, maxItems, itemMax] of [
    ['age_groups', 10, 60],
    ['cost', 10, 60],
    ['medicaid_plans', 30, 80],
    ['serves_counties', 30, 60],
  ]) {
    if (row[key] === undefined || row[key] === null) continue;
    if (!Array.isArray(row[key])) return;
    const list = [];
    const seen = new Set();
    for (const v of row[key]) {
      if (typeof v !== 'string') return;
      const s = v.trim();
      if (!s) continue;
      if (s.length > itemMax) return;
      const k = s.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      list.push(s);
      if (list.length > maxItems) return;
    }
    if (list.length) payload[key] = list;
  }
  if (row.sources !== undefined && row.sources !== null) {
    const sources = sanitizeSources(row.sources);
    if (sources === null) return;
    if (sources.length) payload.sources = sources;
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_CANDIDATE_BYTES) return;
  return result;
}

function identity(row, region) {
  const name = normalizeName(row.name);
  const org = normalizeName(row.organization);
  const phone = normalizePhone(row.phone);
  const domain = normalizeDomain(row.website);
  const address = normalizeAddress(row.address);
  const { street, town } = office(row, region);
  const places = street && town ? [name, org].filter(Boolean).map(n => 'location:' + [n, street, town].join(':')) : [];
  // A certified additional location intentionally shares the parent program's
  // name and admission line. Deduplicate these sites by physical office.
  if (row.source_kind === 'oasas' && row.payload?.additional_location && places.length) {
    return [...places, 'oasas:' + row.external_id];
  }
  // Multi-location registries (CMS, HUD) can have separate facilities sharing an
  // organization name, phone, or domain; deduplicate by physical office and registry ID.
  if (row.source_kind === 'cms' || row.source_kind === 'hud') {
    const county = stripCountyLabel(row.county, region).toLowerCase();
    const streetPlaces = !places.length && street && county
      ? [name, org].filter(Boolean).map(n => 'location:' + [n, street, county].join(':'))
      : [];
    const registryKeys = [
      ...places,
      ...streetPlaces,
      address && phone && 'office:' + address + ':' + phone,
      address && domain && 'site:' + address + ':' + domain,
      row.external_id && row.source_kind + ':' + row.external_id,
    ].filter(Boolean);
    if (registryKeys.length) return registryKeys;
  }
  const keys = [name && 'name:' + name, org && 'name:' + org,
    phone && domain && 'contact:' + phone + ':' + domain,
    address && phone && 'office:' + address + ':' + phone,
    address && domain && 'site:' + address + ':' + domain,
    row.external_id && row.source_kind && row.source_kind + ':' + row.external_id];
  return [...keys.filter(Boolean), ...places];
}

export function dedupAndScore(candidates, listings = [], region = REGION) {
  const seen = new Set(listings.flatMap(row => identity(row, region)));
  const counts = new Map();
  for (const l of listings) counts.set(l.category, (counts.get(l.category) || 0) + 1);
  const ranked = [];
  for (const row of candidates) {
    if (!row?.name || row.inactive || !safeRecord(row)) continue;
    const keys = identity(row, region);
    if (!keys.length) continue;
    const phone = normalizePhone(row.phone);
    const points = 20 + (countyFor(row.county, region) ? 25 : 0)
      + Math.round(25 / (1 + (counts.get(row.category) || 0)))
      + (phone ? 8 : 0) + (normalizeDomain(row.website) ? 8 : 0)
      + (phone && row.phone_verified === true ? 7 : 0)
      + (normalizeDomain(row.website) && row.website_verified === true ? 7 : 0);
    const item = { ...row, phone, dedup_key: sha256(keys[0]), score: points / 100 };
    if (Buffer.byteLength(JSON.stringify(item), 'utf8') > MAX_CANDIDATE_BYTES) continue;
    ranked.push(item);
  }
  ranked.sort((a, b) => b.score - a.score || a.dedup_key.localeCompare(b.dedup_key)
    || String(a.external_id).localeCompare(String(b.external_id)));
  return ranked.filter(row => {
    const keys = identity(row, region);
    if (keys.some(k => seen.has(k))) return false;
    keys.forEach(k => seen.add(k));
    return true;
  });
}
