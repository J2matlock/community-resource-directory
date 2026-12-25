import { REGION } from '../../src/region.js';
import { INTAKE_METHODS, SERVICE_MODES, RESEARCH_FIELDS, isDonationUrl, isHttpUrl, isRestrictedListing } from '../../src/lib/listing-rules.js';
import { normalizeAddress, normalizeName, normalizePhone, office, safeRecord, stripCountyLabel } from './dedup-and-score.mjs';
import { sameHours } from './structured-data.mjs';

const registries = new Set(['oasas', 'hrsa', 'nys_socrata', 'npi', 'cms', 'hud']);
const names = row => new Set([row.name, row.organization].map(normalizeName).filter(Boolean));
const normCounty = (value, region = REGION) => stripCountyLabel(typeof value === 'string' ? value : '', region).toLowerCase();

function siteCounties(site, region) {
  const { row } = site;
  const townCounty = new Map(
    Object.entries(region?.townCounty || {}).map(([t, c]) => [normalizeAddress(t), normCounty(c, region)]),
  );
  const rawCounty = normCounty(row?.county, region);
  const multiService = Array.isArray(row?.payload?.service_counties) && row.payload.service_counties.length > 1;
  const multiOnly = row?.payload?.multi_county_only === true;
  if (!rawCounty || rawCounty === 'regional' || multiService || multiOnly) {
    if (site.town && townCounty.get(site.town)) return new Set([townCounty.get(site.town)]);
    const zipCounty = site.zip && region?.zips && normCounty(region.zips[site.zip], region);
    if (zipCounty) return new Set([zipCounty]);
    const phys = normCounty(row?.payload?.physical_county, region);
    if (phys && phys !== 'regional') return new Set([phys]);
    if (multiOnly || multiService) return new Set();
  }
  if (rawCounty && rawCounty !== 'regional') return new Set([rawCounty]);
  let serves = row?.serves_counties;
  if (typeof serves === 'string' && serves.trimStart().startsWith('[')) {
    try { serves = JSON.parse(serves); } catch { serves = []; }
  }
  if (Array.isArray(serves)) {
    const out = serves.map(c => normCounty(c, region)).filter(c => c && c !== 'regional');
    if (out.length) return new Set(out);
  }
  const zipCounty = site.zip && region?.zips && normCounty(region.zips[site.zip], region);
  return zipCounty ? new Set([zipCounty]) : new Set();
}

function sameAddress(a, b, region) {
  if (!a.street || a.street !== b.street) return false;
  if (a.town && b.town && a.town !== b.town) return false;
  if (a.zip && b.zip && a.zip !== b.zip) return false;
  const ac = siteCounties(a, region), bc = siteCounties(b, region);
  if (ac.size && bc.size) return [...ac].some(c => bc.has(c));
  return Boolean(a.town && b.town && a.town === b.town);
}

function sameSite(a, b) {
  const canonical = value => {
    if (!isHttpUrl(value)) return '';
    const u = new URL(value);
    return u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '') + u.search;
  };
  return canonical(a) === canonical(b);
}

function changes(record, listing, byAddress, region) {
  const fields = {};
  const { row } = record;
  const mgmtOnly = row.payload?.contact_provenance === 'management_agent';
  const ext = String(row.payload?.admission_phone_ext ?? '').match(/^\d{1,6}$/)?.[0];
  const oldExt = String(listing.row.phone).match(/(?:ext(?:ension)?\.?|x|#)\s*(\d{1,6})$/i)?.[1];
  if (byAddress && !mgmtOnly && record.phone && (record.phone !== listing.phone || (ext && ext !== oldExt)) &&
      record.phone !== normalizePhone(listing.row.fax)) {
    fields.phone = record.phone + (ext ? ' x' + ext : '');
  }
  if (!byAddress && record.street && !sameAddress(record, listing, region) && row.address.length <= 300) {
    fields.address = row.address;
  }
  if (!mgmtOnly && isHttpUrl(row.website) && !isDonationUrl(row.website) && !isDonationUrl(listing.row.website) &&
      !sameSite(row.website, listing.row.website)) fields.website = row.website;
  if (typeof row.hours === 'string' && row.hours.trim() && row.hours.length <= 500 &&
      !sameHours(row.hours, listing.row.hours)) fields.hours = row.hours;
  if (typeof row.eligibility === 'string' && row.eligibility.trim() && row.eligibility.length <= 1000 &&
      row.eligibility.trim().toLowerCase() !== listing.row.eligibility?.trim().toLowerCase()) fields.eligibility = row.eligibility;

  // Missing designations aren't proof that an existing service has stopped.
  for (const [key, allowed] of [['service_modes', SERVICE_MODES], ['intake_method', INTAKE_METHODS]]) {
    if (!Array.isArray(row[key])) continue;
    const before = Array.isArray(listing.row[key]) ? listing.row[key] : [];
    const additions = row[key].filter(v => allowed.includes(v) && !before.includes(v));
    if (!additions.length || (before.includes('appointment_only') && additions.includes('walk_in'))) continue;
    fields[key] = [...new Set([...before, ...additions])];
  }
  return Object.fromEntries(Object.entries(fields).filter(([key]) => RESEARCH_FIELDS.includes(key)));
}

// Resolve the organization first. Require an independent, unique site match
// before comparing any values. Never use a disputed phone to prove a phone
// change, or a disputed address to prove an address change.
export function reconcileRecords(records, listings, { region = REGION, observed_at = new Date().toISOString() } = {}) {
  const byName = new Map();
  for (const listing of listings) {
    if (!listing?.id || isRestrictedListing(listing)) continue;
    const site = office(listing, region);
    for (const name of names(listing)) {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(site);
    }
  }

  const proposals = new Map();
  for (const row of records) {
    if (!registries.has(row?.source_kind) || !safeRecord(row)) continue;
    const record = office(row, region);
    const possible = [...new Set([...names(row)].flatMap(name => byName.get(name) || []))];
    const byAddress = possible.filter(site => sameAddress(record, site, region));
    const byPhone = (row.payload?.additional_location || row.payload?.contact_provenance === 'management_agent')
      ? []
      : possible.filter(site => record.phone && record.phone === site.phone && record.town && record.town === site.town);
    const matches = new Set([...byAddress, ...byPhone]);
    if (matches.size !== 1) continue;
    const [listing] = matches;
    const closed = row.inactive === true;
    const fields = closed ? {} : changes(record, listing, byAddress.length === 1, region);
    if (!closed && !Object.keys(fields).length) continue;
    const matched_on = byAddress.length ? ['organization', 'address'] : ['organization', 'phone', 'town'];
    const proposal = {
      listing_id: listing.row.id, proposal_type: closed ? 'closure_signal' : 'field_change',
      summary: closed ? 'Registry marks this site inactive. Confirm before making changes.'
        : 'A public registry reports different service details. Confirm with the organization.',
      fields, evidence_json: JSON.stringify({ observed_at, source_kind: row.source_kind, external_id: row.external_id,
        matched_on, signal: closed ? 'registry_inactive' : 'registry_drift', signals: Object.keys(fields) }),
    };
    if (safeRecord(proposal)) proposals.set(JSON.stringify(proposal), proposal);
  }
  return [...proposals.values()];
}
