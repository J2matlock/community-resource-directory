import { REGION } from '../../../src/region.js';
import { publicText, sha256 } from '../safe-fetch.mjs';
import { candidate, countyFor, normalizeAddress, normalizeName, safeRecord } from '../dedup-and-score.mjs';

export const CMS_BASE = 'https://data.cms.gov/provider-data/api/1/datastore/query';

export const CMS_DATASETS = [
  { id: '4pq5-n9py', kind: 'nursing_home', category: 'Senior Living and Nursing Homes', countyCol: 'countyparish', stateCol: 'state' },
  { id: 'xubh-q36u', kind: 'hospital', category: 'Hospitals', countyCol: 'countyparish', stateCol: 'state' },
  { id: '6jpm-sxkc', kind: 'home_health', category: 'Home Care', cityCol: 'citytown', stateCol: 'state' },
  { id: '252m-zfp9', kind: 'hospice', category: 'Hospice', countyCol: 'countyparish', stateCol: 'state' },
];

const PAGE_SIZE = 500;
const MAX_RECORD_BYTES = 16384;
const MAX_RECORDS_PER_DATASET = 5000;

const scalarStr = (v, max = 300) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) return null;
  const s = String(v).trim();
  return s.length > max ? null : s;
};
const cleanValue = (v, max = 100) => {
  const s = scalarStr(v, max);
  return !s || s === '-' || /^not available$/i.test(s) ? undefined : s;
};
const cleanRating = v => {
  const s = cleanValue(v, 20);
  if (s === undefined || !/^\d+(?:\.\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 5 ? s : undefined;
};
const cleanBeds = v => {
  const s = cleanValue(v, 20);
  if (s === undefined || !/^\d+(?:\.\d+)?$/.test(s)) return undefined;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? s : undefined;
};

function cmsPrefill(kind) {
  const base = {
    cost: ['Insurance'],
    medicaid_plans: ['Medicare', 'Medicaid (call to check plan)'],
  };
  if (kind === 'nursing_home') {
    return { ...base, age_groups: ['Adults', 'Seniors'], service_modes: ['in_person'] };
  }
  if (kind === 'hospital') {
    return { ...base, service_modes: ['in_person'] };
  }
  if (kind === 'home_health' || kind === 'hospice') {
    return { ...base, service_modes: ['home_visit'] };
  }
  return base;
}

/** Build a CMS Provider Data Catalog datastore query filtered by state and page offset. */
export function buildCmsQuery(dataset, region = REGION, offset = 0) {
  const state = (scalarStr(region.stateCode || region.state || 'NY', 20) || 'NY').toUpperCase();
  const stateCol = dataset?.stateCol || 'state';
  const query = new URLSearchParams({
    'conditions[0][property]': stateCol,
    'conditions[0][value]': state,
    limit: String(PAGE_SIZE),
    offset: String(offset),
  });
  return `${CMS_BASE}/${encodeURIComponent(dataset.id)}/0?${query}`;
}

/** Screen and normalize one CMS Provider Data record into a public directory candidate. */
export function normalizeCmsRecord(r, dataset, region = REGION) {
  if (!safeRecord(r) || Array.isArray(r)) return;
  const state = scalarStr(r[dataset?.stateCol || 'state'] ?? r.state, 20);
  const town = scalarStr(r[dataset?.cityCol || 'citytown'] ?? r.citytown ?? r.city, 80);
  const rawCounty = scalarStr(dataset?.countyCol ? r[dataset.countyCol] : (r.countyparish ?? r.county), 80);
  const zip = scalarStr(r.zip_code ?? r.zip, 20);
  if (state === null || town === null || rawCounty === null || zip === null) return;

  const townMatch = !rawCounty && town
    ? Object.entries(region.townCounty || {}).find(([t]) => t.toLowerCase() === town.toLowerCase())?.[1]
    : '';
  const zip5 = zip.match(/^(\d{5})/)?.[1] || '';
  const zipMatch = !rawCounty && !townMatch && zip5 ? region.zips?.[zip5] : '';
  const county = countyFor(rawCounty || townMatch || zipMatch, region, state);
  if (!county) return;

  const ccn = scalarStr(r.cms_certification_number_ccn ?? r.facility_id ?? r.id, 40);
  const name = scalarStr(r.provider_name ?? r.facility_name ?? r.name, 200);
  const street = scalarStr(r.provider_address ?? r.address ?? r.address_line_1, 200);
  const phone = scalarStr(r.telephone_number ?? r.phone, 40);
  if (ccn === null || !name || street === null || phone === null) return;

  const street2 = cleanValue(r.address_line_2, 100);
  const address = [street, street2, town, zip].filter(Boolean).join(', ');
  if (address.length > 300) return;

  const rating = cleanRating(r.overall_rating ?? r.hospital_overall_rating ?? r.quality_of_patient_care_star_rating);
  const beds = cleanBeds(r.number_of_certified_beds);
  const emergency = cleanValue(r.emergency_services, 40);

  const item = candidate({
    source_kind: 'cms',
    external_id: ccn ? `${dataset.id}:${ccn}` : undefined,
    name,
    category: dataset.category,
    county,
    state,
    town,
    phone,
    address,
    payload: {
      dataset: dataset.id,
      cms_kind: dataset.kind,
      ...(ccn && { ccn }),
      ...(rating !== undefined && { rating }),
      ...(beds !== undefined && { beds }),
      ...(emergency !== undefined && { emergency_services: emergency }),
      ...cmsPrefill(dataset.kind),
    },
  }, region);
  if (!item || Buffer.byteLength(JSON.stringify(item), 'utf8') > MAX_RECORD_BYTES) return;
  return item;
}

function storeCmsItem(targetMap, item) {
  const existing = targetMap.get(item.external_id);
  if (!existing) {
    targetMap.set(item.external_id, item);
    return;
  }
  const sameOffice = normalizeName(existing.name) === normalizeName(item.name)
    && normalizeAddress(existing.address) === normalizeAddress(item.address);
  if (sameOffice) return;
  const suffix = sha256(`${normalizeName(item.name)}|${normalizeAddress(item.address)}`).slice(0, 8);
  const conflictId = `${item.external_id}#${suffix}`.slice(0, 500);
  existing.payload = { ...existing.payload, ccn_conflict: true };
  if (!targetMap.has(conflictId)) {
    targetMap.set(conflictId, {
      ...item,
      external_id: conflictId,
      payload: { ...item.payload, ccn_conflict: true },
    });
  }
}

/** Query CMS Provider Data Catalog datasets for nursing homes, hospitals, home health, and hospice. */
export async function cmsProviderData({
  region = REGION,
  datasets = CMS_DATASETS,
  onError,
  onSuccess,
  maxPages = 10,
  ...options
} = {}) {
  const records = new Map();
  const cap = Math.max(1, Math.min(20, Number(maxPages) || 10));
  for (const dataset of datasets) {
    const baseUrl = buildCmsQuery(dataset, region, 0);
    try {
      const seen = new Set();
      const datasetRecords = new Map();
      let offset = 0;
      for (let n = 0; n < cap; n++) {
        const data = JSON.parse(await publicText(buildCmsQuery(dataset, region, offset), {
          maxBytes: 16 * 1024 * 1024,
          ...options,
        }));
        const page = Array.isArray(data) ? data : data?.results;
        if (!Array.isArray(page)) throw new Error('Unexpected CMS response');
        const key = sha256(JSON.stringify(page));
        if (seen.has(key)) throw new Error('Repeated CMS page');
        seen.add(key);
        for (const row of page) {
          const item = normalizeCmsRecord(row, dataset, region);
          if (!item) continue;
          storeCmsItem(datasetRecords, item);
          if (datasetRecords.size > MAX_RECORDS_PER_DATASET) throw new Error('CMS record limit reached');
        }
        offset += page.length;
        const hasTotal = data && !Array.isArray(data) && Object.hasOwn(data, 'count')
          && data.count !== null && data.count !== '' && Number.isFinite(Number(data.count)) && Number(data.count) >= 0;
        if (hasTotal) {
          const total = Number(data.count);
          if (offset >= total) break;
          if (page.length === 0) throw new Error('Incomplete CMS results');
          if (n + 1 >= cap) throw new Error('CMS page limit reached');
        } else {
          if (page.length < PAGE_SIZE) break;
          if (n + 1 >= cap) throw new Error('CMS page limit reached');
        }
      }
      for (const item of datasetRecords.values()) storeCmsItem(records, item);
      onSuccess?.(baseUrl);
    } catch (error) {
      if (!onError) throw error;
      onError(baseUrl);
    }
  }
  return [...records.values()];
}
