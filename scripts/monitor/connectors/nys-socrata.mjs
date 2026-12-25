import { REGION } from '../../../src/region.js';
import { publicText, sha256 } from '../safe-fetch.mjs';
import { candidate, countyFor, safeRecord, stripCountyLabel } from '../dedup-and-score.mjs';

export const datasets = [
  { id: '6nvr-tbv8', category: 'Mental Health', county: 'program_county' },
  { id: 'qq4h-8p86', category: 'Food', snap: true },
  { id: 'g4i5-r6zx', county: 'counties_boroughs_served', countyLike: true, category: 'Food', health: true },
  { id: 'vn5v-hh5r', category: 'Medical', health: true },
];

export const expandedDatasets = [
  { id: 'cb42-qumz', category: 'Child Care', county: 'county' },
  { id: 'q88j-j2mi', category: 'Youth Programs', county: null },
  { id: 'gthh-7nri', category: 'Disability Services', filterField: 'region_covered', filterLike: '%4%' },
  { id: 'ieqx-cqyk', category: 'Disability Services', county: 'county' },
  { id: 'jwv3-3scj', category: 'Aging and Seniors', county: 'county_name', countyLike: true },
  { id: 'izta-vnpq', category: 'Senior Living and Nursing Homes', county: 'county', health: true },
  {
    id: '5fre-5bds',
    category: 'Food',
    county: 'county',
    health: true,
    select: 'site_id,site_name,site_type,local_agency_name,street_address,city,state,zip_code,county',
    group: 'site_id,site_name,site_type,local_agency_name,street_address,city,state,zip_code,county',
    order: 'site_id,site_name,site_type,local_agency_name,street_address,city,state,zip_code,county',
    minReportingMonths: 14,
  },
];

const ALLOWED_CHILDCARE_TYPES = new Set([
  'DCC',
  'SACC',
  'SDCC',
  'DAY CARE CENTER',
  'SCHOOL-AGE CHILD CARE',
  'SMALL DAY CARE CENTER',
]);
const AFFIRMATIVE = /^(?:y|yes|true|1|t)$/i;
const NEGATIVE_OR_EMPTY = /^(?:n|no|false|0|f|)$/i;
const MAX_RECORDS_PER_DATASET = 5000;

const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
const escapeLike = value => String(value).replace(/[\\%_]/g, m => '\\' + m);
const escapeRe = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const scalarStr = (v, max = 300) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) return null;
  const s = String(v).trim();
  return s.length > max ? null : s;
};
const scalarAny = (v, max = 100) => {
  if (v === undefined || v === null) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return scalarStr(v, max);
};
const firstStr = (values, max = 300) => {
  for (const v of values) {
    const s = scalarStr(v, max);
    if (s) return s;
  }
  return '';
};

export function cleanPhone(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) return '';
  const stripped = String(raw).replace(/\(\s*(?:fax|telefax)[^)]*\d{4}[^)]*\)/gi, ' ');
  const parts = stripped.split(/[;|/\n]|\bor\b|,(?=\s*(?:tel|phone|main|office|fax|telefax|[+(]|\d{3}))/i);
  for (const part of parts) {
    if (!part || /\b(?:fax|telefax)\b|^\s*f\s*:/i.test(part)) continue;
    const match = part.match(
      /(?<!\d)(?<!\d[-.\s])(?:\+?1(?:[-.\s]+|(?=\d{10}(?!\d))))?(?:\((\d{3})\)|(\d{3}))[-.\s]*(\d{3})[-.\s]*(\d{4})(?![\d-])(?:\s*(?:ext(?:ension)?\.?|x)\s*(\d{1,6})(?!\d))?/i,
    );
    if (!match) continue;
    const area = match[1] || match[2];
    const digits = `${area}${match[3]}${match[4]}`;
    return match[5] ? `${digits} x${match[5]}` : digits;
  }
  return '';
}

export function buildSodaQuery(dataset, region = REGION, offset = 0, options = {}) {
  const host = dataset.health ? 'health.data.ny.gov' : 'data.ny.gov';
  const query = new URLSearchParams({
    ...(dataset.select ? { $select: dataset.select } : {}),
    ...(dataset.group ? { $group: dataset.group } : {}),
    $limit: '500',
    $offset: offset,
    $order: dataset.order || ':id',
  });
  const clauses = [];
  if (dataset.filterField && dataset.filterLike) {
    clauses.push(dataset.filterField + ' like ' + quote(dataset.filterLike));
  } else if (dataset.county !== null && dataset.county !== false) {
    const col = dataset.county || 'county';
    const counties = (region.counties || []).map(c => stripCountyLabel(c, region).toUpperCase()).filter(Boolean);
    if (counties.length) {
      const exact = counties.map(quote).join(',');
      if (dataset.countyLike) {
        const likes = counties.map(c => 'upper(' + col + ') like ' + quote('%' + escapeLike(c) + '%'));
        clauses.push('(upper(' + col + ') in (' + exact + ') OR ' + likes.join(' OR ') + ')');
      } else {
        clauses.push('upper(' + col + ') in (' + exact + ')');
      }
    }
  }
  if (dataset.minReportingMonths > 0) {
    const d = new Date(options.now ?? Date.now());
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - dataset.minReportingMonths);
    clauses.push('reporting_month >= ' + quote(d.toISOString().slice(0, 7) + '-01'));
  }
  if (clauses.length) query.set('$where', clauses.join(' AND '));
  return 'https://' + host + '/resource/' + dataset.id + '.json?' + query;
}

export function normalizeSocrata(r, dataset, region = REGION) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return;

  // Reject any crisis-shelter record immediately across all datasets (Rule 2).
  for (const [k, v] of Object.entries(r)) {
    if (/^(?:is_)?crisis_?shelter$/i.test(k)) {
      if (v === true || v === 1) return;
      const str = scalarStr(v, 40);
      if (str === null || AFFIRMATIVE.test(str)) return;
      if (!NEGATIVE_OR_EMPTY.test(str) && v !== false && v !== 0 && v !== null && v !== undefined) return;
    }
  }

  let screenTarget = r;
  // q88j-j2mi uses a boolean schema column named crisis_shelter; only negative/empty
  // values survive the gate above and may be stripped from the key-name check.
  if (dataset.id === 'q88j-j2mi' && Object.hasOwn(r, 'crisis_shelter')) {
    const { crisis_shelter: _flag, ...rest } = r;
    screenTarget = rest;
  }
  if (!safeRecord(screenTarget)) return;

  const market = dataset.snap || dataset.id === 'qq4h-8p86';
  const rawSnap = r.snap_status ?? r.snap ?? r.accepts_snap;
  const snap = scalarAny(rawSnap, 40);
  if (snap === null) return;
  if (market && !/^(y|yes|true|1|accepted)$/i.test(snap)) return;

  const desc = scalarStr(r.description, 2000);
  if (desc === null) return;
  if (dataset.category === 'Medical' && desc && !/clinic|health center|diagnostic|primary care|outpatient|hospital extension/i.test(desc)) return;

  // Rule 1 / privacy: allowlist nonresidential childcare types only (never FDC/GFDC/LE/missing)
  // and exclude omitted addresses or non-active facilities.
  const programType = scalarStr(r.program_type, 80);
  const facilityStatus = scalarStr(r.facility_status, 80);
  const addressOmitted = scalarAny(r.address_omitted, 20);
  if (programType === null || facilityStatus === null || addressOmitted === null) return;
  if (dataset.id === 'cb42-qumz') {
    if (!programType || !ALLOWED_CHILDCARE_TYPES.has(programType.toUpperCase())) return;
    if (AFFIRMATIVE.test(addressOmitted)) return;
    if (!/^(?:license|licensed|registration|registered|active)$/i.test(facilityStatus)) return;
  } else if (facilityStatus && /revok|suspend|denied|closed|inactive|terminat/i.test(facilityStatus)) {
    return;
  }

  const bedType = scalarStr(r.bed_type_service_category, 60);
  if (bedType === null) return;
  if (dataset.id === 'izta-vnpq' && bedType && bedType !== 'NHBEDSAV') return;

  const streetNum = scalarStr(r.street_number, 30);
  const streetName = scalarStr(r.street_name, 160);
  if (streetNum === null || streetName === null) return;
  const streetParts = [streetNum, streetName].filter(Boolean).join(' ').trim();
  const street = firstStr([r.program_address_1, r.address_line_1, r.address1, r.site_address, r.street_address, streetParts, r.address], 200);
  const city = firstStr([r.program_city, r.site_city, r.city], 80);
  // Never project cb42-qumz provider_name (often an individual's personal name) or personal emails.
  const name = firstStr([r.program_name, r.market_name, r.site_name, r.wic_site_name, r.facility_name, r.service_provider, r.agency_name, r.agency, r.name], 200);
  if (!name) return;

  const rawState = firstStr([r.state, r.program_state], 40);
  const stateCode = (scalarStr(region.stateCode || region.state || 'NY', 20) || 'NY').toUpperCase();
  const state = rawState && region.stateName && rawState.toLowerCase() === region.stateName.toLowerCase()
    ? stateCode : rawState;
  if (state && state.toUpperCase() !== stateCode) return;

  const rawZip = firstStr([r.zip, r.fac_zip, r.program_zip, r.zip_code], 20);
  const zip = rawZip ? rawZip.replace(/^[A-Z]{2}\s+/i, '').trim() : '';
  const zip5 = zip.match(/^(\d{5})/)?.[1] || '';

  const rawCounty = firstStr([r.program_county, r.site_county, r.counties_boroughs_served, r.county, r.county_name], 300);
  const serviceCounties = rawCounty
    ? (region.counties || []).filter(c => new RegExp('\\b' + escapeRe(stripCountyLabel(c, region)) + '\\b', 'i').test(rawCounty)).sort()
    : [];
  if (rawCounty && !serviceCounties.length) return;

  const townMatch = city
    ? Object.entries(region.townCounty || {}).find(([t]) => t.toLowerCase() === city.toLowerCase())?.[1]
    : '';
  const zipMatch = zip5 ? region.zips?.[zip5] : '';
  const outOfAreaCity = city && (region.outOfAreaTowns || []).some(t => t.toLowerCase() === city.toLowerCase());
  const rawSingleCounty = rawCounty ? countyFor(rawCounty, region, state) : '';

  const physicalCounty = outOfAreaCity
    ? ''
    : (countyFor(townMatch, region, state) || countyFor(zipMatch, region, state) || rawSingleCounty || '');

  const multiCountyOnly = !physicalCounty && serviceCounties.length > 0;
  if (!physicalCounty && !multiCountyOnly) return;

  const phoneOmitted = scalarAny(r.phone_number_omitted, 20);
  if (phoneOmitted === null) return;
  const omitPhone = dataset.id === 'cb42-qumz' && AFFIRMATIVE.test(phoneOmitted);
  const rawPhone = (market || omitPhone)
    ? '' : firstStr([r.program_phone, r.agency_phone, r.fac_phone, r.site_phone, r.phone, r.phone_number], 80);

  const progCode = scalarStr(r.program_code, 60);
  const facCode = scalarStr(r.facility_code, 60);
  if (progCode === null || facCode === null) return;
  const identifier = firstStr([r.fac_id, r.facility_id, r.site_number, r.site_id, r.id], 80)
    || (progCode && [facCode, progCode, name, street].filter(Boolean).join('-'));

  const serviceCategory = scalarStr(r.service_category, 100);
  const providerType = scalarStr(r.provider_type, 100);
  const siteType = scalarStr(r.site_type, 100);
  if (serviceCategory === null || providerType === null || siteType === null) return;

  const payload = { dataset: dataset.id, ...(snap && { snap_status: snap }) };
  if (programType) payload.program_type = programType;
  if (facilityStatus) payload.facility_status = facilityStatus;
  if (serviceCategory) payload.service_category = serviceCategory;
  if (providerType) payload.provider_type = providerType;
  if (siteType) payload.site_type = siteType;
  if (bedType) payload.bed_type = bedType;
  if (serviceCounties.length) {
    payload.service_counties = serviceCounties;
    payload.serves_counties = serviceCounties;
  }
  if (dataset.id === 'g4i5-r6zx' || dataset.id === '5fre-5bds') {
    payload.cost = ['Free'];
    payload.age_groups = ['Children'];
    payload.service_modes = ['in_person'];
  } else if (
    ['6nvr-tbv8', 'gthh-7nri', 'ieqx-cqyk', 'jwv3-3scj'].includes(dataset.id) ||
    ['Mental Health', 'Substance Use and Recovery', 'Disability Services', 'Aging and Seniors'].includes(dataset.category)
  ) {
    payload.service_modes = ['in_person'];
  }
  if (multiCountyOnly) {
    payload.multi_county_only = true;
    if (outOfAreaCity && rawCounty && new RegExp('\\b' + escapeRe(city) + '\\b', 'i').test(rawCounty)) {
      payload.physical_county = city;
    }
  }

  let website = '';
  for (const cand of [r.web_site, r.website, r.link_to_website, r.market_link, r.url]) {
    if (typeof cand === 'string' && cand.trim()) { website = cand.trim(); break; }
    if (cand && typeof cand === 'object' && !Array.isArray(cand) && typeof cand.url === 'string' && cand.url.trim()) {
      website = cand.url.trim(); break;
    }
  }

  const hours = firstStr([r.operation_hours, r.hours], 500);
  const eligibility = firstStr([r.populations_served], 1000);
  const address = [street, city, zip].filter(Boolean).join(', ');
  if (address.length > 300) return;

  return candidate({
    source_kind: 'nys_socrata',
    external_id: identifier && dataset.id + ':' + identifier,
    name,
    category: dataset.category,
    county: physicalCounty,
    state,
    town: city,
    // The market contact may be an individual manager.
    phone: cleanPhone(rawPhone),
    website,
    address,
    ...(hours && { hours }),
    ...(eligibility && { eligibility }),
    payload,
  }, region);
}

export async function nysSocrata({ region = REGION, sources, includeExpanded = false, onError, onSuccess, maxPages = 20, ...options } = {}) {
  if ((region.stateCode || region.state || 'NY').toUpperCase() !== 'NY') return [];
  const activeSources = sources ?? (includeExpanded ? [...datasets, ...expandedDatasets] : datasets);
  const rows = [];
  for (const dataset of activeSources) {
    const baseUrl = buildSodaQuery(dataset, region, 0, options);
    try {
      const seen = new Set();
      const datasetRows = [];
      const cap = Math.min(20, maxPages);
      for (let n = 0; n < cap; n++) {
        const offset = n * 500;
        const page = JSON.parse(await publicText(buildSodaQuery(dataset, region, offset, options), options));
        if (!Array.isArray(page)) throw new Error('Unexpected Socrata response');
        const key = sha256(JSON.stringify(page));
        if (seen.has(key)) throw new Error('Repeated Socrata page');
        seen.add(key);
        for (const row of page) {
          const item = normalizeSocrata(row, dataset, region);
          if (item) {
            datasetRows.push(item);
            if (datasetRows.length > MAX_RECORDS_PER_DATASET) throw new Error('Socrata record limit reached');
          }
        }
        if (page.length < 500) break;
        if (n + 1 >= cap) throw new Error('Socrata page limit reached');
      }
      rows.push(...datasetRows);
      onSuccess?.(baseUrl);
    } catch (error) {
      if (!onError) throw error;
      onError(baseUrl);
    }
  }
  return rows;
}
