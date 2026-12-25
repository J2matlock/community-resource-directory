import { REGION } from '../../../src/region.js';
import { publicText, sha256 } from '../safe-fetch.mjs';
import { candidate, countyFor, safeRecord, stripCountyLabel } from '../dedup-and-score.mjs';

export const endpoint = 'https://gisportal.hrsa.gov/server/rest/services/HealthCareFacilities/PrimaryHealthCareFacilities_FS/MapServer/0/query';
export const HPSA_BASE = 'https://gisportal.hrsa.gov/server/rest/services/Shortage/HealthProfessionalShortageAreas_FS/MapServer';
export const HPSA_LAYERS = [
  { id: 1, discipline: 'Dental', kind: 'facility' },
  { id: 3, discipline: 'Dental', kind: 'area' },
  { id: 5, discipline: 'Mental Health', kind: 'facility' },
  { id: 7, discipline: 'Mental Health', kind: 'area' },
  { id: 9, discipline: 'Primary Care', kind: 'facility' },
  { id: 11, discipline: 'Primary Care', kind: 'area' },
];

const quote = s => "'" + String(s).replaceAll("'", "''") + "'";
const NY_COUNTY_FIPS = { warren: '36113', washington: '36115', saratoga: '36091' };
const STATE_NAMES = { NY: 'New York', VT: 'Vermont', MA: 'Massachusetts', CT: 'Connecticut', PA: 'Pennsylvania', NJ: 'New Jersey' };
const MAX_RECORDS_PER_LAYER = 5000;

const scalarStr = (v, max = 200) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) return null;
  const s = String(v).trim();
  return s.length > max ? null : s;
};
const firstStr = (values, max = 200) => {
  for (const v of values) {
    const s = scalarStr(v, max);
    if (s) return s;
  }
  return '';
};
const cleanBoundedNum = (v, min, max) => {
  if (v === undefined || v === null || v === '') return null;
  let n;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    n = v;
  } else if (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
    n = Number(v.trim());
  } else {
    return null;
  }
  return n >= min && n <= max ? n : null;
};

function regionCountyFipsMaps(region) {
  const countyToFips = {};
  const fipsToCounty = {};
  const state = (scalarStr(region?.stateCode || region?.state || 'NY', 20) || 'NY').toUpperCase();
  if (state === 'NY') {
    for (const c of region?.counties || []) {
      const norm = stripCountyLabel(c, region).toLowerCase();
      if (Object.hasOwn(NY_COUNTY_FIPS, norm)) {
        countyToFips[norm] = NY_COUNTY_FIPS[norm];
        fipsToCounty[NY_COUNTY_FIPS[norm]] = c;
      }
    }
  }
  for (const [k, v] of Object.entries(region?.countyFips || {})) {
    const ks = scalarStr(k, 80);
    const vs = scalarStr(v, 80);
    if (!ks || !vs) continue;
    if (/^\d{5}$/.test(ks)) {
      const matched = countyFor(vs, region);
      if (matched) {
        fipsToCounty[ks] = matched;
        countyToFips[stripCountyLabel(matched, region).toLowerCase()] = ks;
      }
    } else if (/^\d{5}$/.test(vs)) {
      const matched = countyFor(ks, region);
      if (matched) {
        fipsToCounty[vs] = matched;
        countyToFips[stripCountyLabel(matched, region).toLowerCase()] = vs;
      }
    }
  }
  return { countyToFips, fipsToCounty };
}

export async function hrsaHealthCenters({ region = REGION, onSuccess, includeInactive = false, maxPages = 20, ...options } = {}) {
  const label = stripCountyLabel(region.countyLabel || 'County', region) || String(region.countyLabel || 'County').trim();
  const counties = (region.counties || []).flatMap(c => {
    const base = stripCountyLabel(c, region).toUpperCase();
    return [...new Set([quote(base), quote(base + ' COUNTY'), ...(label ? [quote(base + ' ' + label.toUpperCase())] : [])])];
  });
  const query = new URLSearchParams({ f: 'json', returnGeometry: 'false',
    where: 'SITE_STATE_ABBR=' + quote((region.stateCode || region.state || 'NY').toUpperCase()) + ' AND UPPER(COUNTY_NM) IN (' + counties.join(',') + ')',
    orderByFields: 'OBJECTID ASC', resultRecordCount: '1000',
    outFields: 'OBJECTID,SITE_SOURCE_ID,SITE_NM,SITE_PHONE_NUM,SITE_URL,SITE_ADDRESS,SITE_CITY,SITE_STATE_ABBR,SITE_ZIP_CD,COUNTY_NM,HCC_STATUS_DESC,HCC_TYP_DESC',
  });
  const sites = [], seen = new Set();
  let offset = 0;
  for (let n = 0; n < Math.min(20, maxPages); n++) {
    query.set('resultOffset', offset);
    const result = JSON.parse(await publicText(endpoint + '?' + query, options));
    const rows = Array.isArray(result) ? result : result?.features;
    if (result?.error || !Array.isArray(rows) || (!rows.length && result.exceededTransferLimit)) throw new Error('Incomplete HRSA results');
    const key = sha256(JSON.stringify(rows.map(row => row?.attributes?.OBJECTID ?? row?.OBJECTID ?? row)));
    if (seen.has(key)) throw new Error('Repeated HRSA page');
    seen.add(key);
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || !safeRecord(row)) continue;
      if (Object.hasOwn(row, 'attributes') && (!row.attributes || typeof row.attributes !== 'object' || Array.isArray(row.attributes))) continue;
      const r = row.attributes || row;
      if (!safeRecord(r)) continue;
      const statusDesc = firstStr([r.HCC_STATUS_DESC], 80);
      const inactive = /\b(?:closed|inactive|no longer (?:active|operating))\b/i.test(statusDesc);
      if (inactive && !includeInactive) continue;
      const city = firstStr([r.SITE_CITY, r.city], 80);
      const street = firstStr([r.SITE_ADDRESS, r.address], 200);
      const zip = firstStr([r.SITE_ZIP_CD], 20);
      const siteType = firstStr([r.HCC_TYP_DESC], 80);
      const item = candidate({
        source_kind: 'hrsa',
        external_id: firstStr([r.SITE_SOURCE_ID, r.site_id, r.OBJECTID], 60),
        name: firstStr([r.SITE_NM, r.site_name, r.name], 200),
        category: 'Medical',
        county: firstStr([r.COUNTY_NM, r.county], 80),
        state: firstStr([r.SITE_STATE_ABBR, r.state], 20),
        phone: firstStr([r.SITE_PHONE_NUM, r.phone], 40),
        website: firstStr([r.SITE_URL, r.website], 500),
        town: city,
        inactive,
        address: [street, city, zip].filter(Boolean).join(', '),
        payload: {
          program: 'HRSA Health Center',
          ...(siteType && { site_type: siteType }),
          ...(statusDesc && { status: statusDesc }),
          cost: ['Sliding scale', 'Insurance', 'Uninsured OK'],
          medicaid_plans: ['Medicaid (call to check plan)'],
          service_modes: ['in_person'],
        },
      }, region);
      if (item) sites.push(item);
    }
    if (!result.exceededTransferLimit) {
      onSuccess?.(endpoint);
      return sites;
    }
    offset += rows.length;
  }
  throw new Error('HRSA page limit reached');
}

function buildHpsaQuery(layer, region, offset = 0) {
  const state = (scalarStr(region.stateCode || region.state || 'NY', 20) || 'NY').toUpperCase();
  const stateName = scalarStr(region.stateName || STATE_NAMES[state] || state, 80) || state;
  const { countyToFips } = regionCountyFipsMaps(region);
  const fips = (region.counties || [])
    .map(c => countyToFips[stripCountyLabel(c, region).toLowerCase()])
    .filter(Boolean);
  const facility = layer?.kind === 'facility';
  let where;
  let outFields;
  if (facility) {
    where = fips.length === (region.counties || []).length && fips.length > 0
      ? `PRIMARY_STATE_NM=${quote(stateName)} AND CMN_STATE_COUNTY_FIPS_CD IN (${fips.map(quote).join(',')})`
      : `PRIMARY_STATE_NM=${quote(stateName)}`;
    outFields = 'OBJECTID,HPSA_SOURCE_ID,HPSA_NM,HPSA_STATUS_DESC,HPSA_TYP_DESC,HPSA_SCORE,HPSA_DESIG_LAST_UPD_DT_TXT,HPSA_SHORTAGE,DISCIPLINE_CLASS_DESC,CITY,CMN_CITY_NM,PRIMARY_STATE_NM,CMN_STATE_NM,CMN_STATE_COUNTY_FIPS_CD';
  } else {
    const label = stripCountyLabel(region.countyLabel || 'County', region) || String(region.countyLabel || 'County').trim();
    const counties = (region.counties || []).flatMap(c => {
      const base = stripCountyLabel(c, region).toUpperCase();
      return [...new Set([quote(base), quote(base + ' COUNTY'), ...(label ? [quote(base + ' ' + label.toUpperCase())] : [])])];
    });
    const fipsClause = fips.length ? ` OR CMN_STATE_COUNTY_FIPS_CD IN (${fips.map(quote).join(',')})` : '';
    where = `CMN_STATE_ABBR=${quote(state)} AND (UPPER(COUNTY_NM) IN (${counties.join(',')})${fipsClause})`;
    outFields = 'OBJECTID,HPSA_SOURCE_ID,HPSA_NM,HPSA_STATUS_DESC,HPSA_TYP_DESC,HPSA_SCORE,HPSA_DESIG_LAST_UPD_DT_TXT,HPSA_SHORTAGE,DISCIPLINE_CLASS_DESC,COUNTY_NM,CMN_STATE_ABBR,CMN_STATE_COUNTY_FIPS_CD';
  }
  const query = new URLSearchParams({
    f: 'json',
    returnGeometry: 'false',
    where,
    orderByFields: 'OBJECTID ASC',
    resultRecordCount: '1000',
    resultOffset: String(offset),
    outFields,
  });
  return `${HPSA_BASE}/${encodeURIComponent(String(layer.id))}/query?${query}`;
}

function resolveHpsaCounties(a, region, expectedState, fipsToCounty) {
  const abbr = (scalarStr(a.CMN_STATE_ABBR, 20) || '').toUpperCase();
  if (abbr && abbr !== expectedState) return [];
  if (!abbr) {
    const expectedName = (scalarStr(region.stateName || STATE_NAMES[expectedState] || expectedState, 80) || '').toLowerCase();
    const rowState = firstStr([a.PRIMARY_STATE_NM, a.CMN_STATE_NM], 80).toLowerCase();
    if (rowState && rowState !== expectedName && rowState !== expectedState.toLowerCase()) return [];
  }
  const matched = new Set();
  const rawCounty = scalarStr(a.COUNTY_NM, 200);
  if (rawCounty) {
    const exact = countyFor(rawCounty, region);
    if (exact) matched.add(exact);
    for (const c of region.counties || []) {
      const base = stripCountyLabel(c, region).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (base && new RegExp(`\\b${base}\\b`, 'i').test(rawCounty)) matched.add(c);
    }
  }
  const fips = scalarStr(a.CMN_STATE_COUNTY_FIPS_CD, 20);
  if (fips && Object.hasOwn(fipsToCounty, fips)) {
    matched.add(fipsToCounty[fips]);
  }
  if (!matched.size) {
    const city = firstStr([a.CITY, a.CMN_CITY_NM], 80);
    if (city) {
      const townCounty = Object.entries(region.townCounty || {}).find(([t]) => t.toLowerCase() === city.toLowerCase())?.[1];
      const resolved = townCounty ? countyFor(townCounty, region) : '';
      if (resolved) matched.add(resolved);
    }
  }
  return [...matched];
}

/** Query HRSA Health Professional Shortage Areas (HPSA) sublayers for Dental, Mental Health, and Primary Care. */
export async function hrsaShortageAreas({
  region = REGION,
  layers = HPSA_LAYERS,
  includeWithdrawn = true,
  onError,
  onSuccess,
  maxPages = 10,
  ...options
} = {}) {
  const state = (scalarStr(region.stateCode || region.state || 'NY', 20) || 'NY').toUpperCase();
  const { fipsToCounty } = regionCountyFipsMaps(region);
  const cap = Math.max(1, Math.min(20, Number(maxPages) || 10));
  const records = new Map();
  for (const layer of layers) {
    const baseUrl = buildHpsaQuery(layer, region, 0);
    try {
      const seen = new Set();
      const layerRecords = new Map();
      let offset = 0;
      for (let n = 0; n < cap; n++) {
        const result = JSON.parse(await publicText(buildHpsaQuery(layer, region, offset), {
          maxBytes: 16 * 1024 * 1024,
          ...options,
        }));
        const rows = result?.features;
        if (result?.error || !Array.isArray(rows) || (!rows.length && result.exceededTransferLimit)) {
          throw new Error('Incomplete HRSA HPSA results');
        }
        const key = sha256(JSON.stringify(rows.map(row => row?.attributes?.OBJECTID ?? row?.OBJECTID ?? row)));
        if (seen.has(key)) throw new Error('Repeated HRSA HPSA page');
        seen.add(key);
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row) || !safeRecord(row)) continue;
          if (Object.hasOwn(row, 'attributes') && (!row.attributes || typeof row.attributes !== 'object' || Array.isArray(row.attributes))) continue;
          const a = row.attributes || row;
          if (!safeRecord(a)) continue;
          const status = scalarStr(a.HPSA_STATUS_DESC, 60) || '';
          if (!includeWithdrawn && /^withdrawn$/i.test(status)) continue;
          const counties = resolveHpsaCounties(a, region, state, fipsToCounty);
          const hpsa_id = scalarStr(a.HPSA_SOURCE_ID, 60);
          const name = scalarStr(a.HPSA_NM, 200);
          if (!counties.length || !hpsa_id || !name) continue;
          const discipline = scalarStr(layer.discipline || a.DISCIPLINE_CLASS_DESC, 60) || '';
          const type = scalarStr(a.HPSA_TYP_DESC, 80) || '';
          const updated = scalarStr(a.HPSA_DESIG_LAST_UPD_DT_TXT, 40) || '';
          const city = firstStr([a.CITY, a.CMN_CITY_NM], 80);
          const score = cleanBoundedNum(a.HPSA_SCORE, 0, 30);
          const shortageNum = cleanBoundedNum(a.HPSA_SHORTAGE, 0, 10000);
          const shortage = shortageNum !== null ? shortageNum : (scalarStr(a.HPSA_SHORTAGE, 40) || null);
          for (const county of counties) {
            const item = {
              discipline,
              hpsa_id,
              name,
              status,
              score,
              county,
              updated,
              shortage,
              layer: layer.id,
              ...(type && { type }),
              ...(city && { city }),
            };
            if (!safeRecord(item)) continue;
            const dedupKey = `${layer.id}:${item.hpsa_id}:${item.county}`;
            if (!layerRecords.has(dedupKey)) {
              layerRecords.set(dedupKey, item);
              if (layerRecords.size > MAX_RECORDS_PER_LAYER) throw new Error('HRSA HPSA record limit reached');
            }
          }
        }
        if (!result.exceededTransferLimit) break;
        offset += rows.length;
        if (n + 1 >= cap) throw new Error('HRSA HPSA page limit reached');
      }
      for (const [k, item] of layerRecords) {
        if (!records.has(k)) records.set(k, item);
      }
      onSuccess?.(baseUrl, layer);
    } catch (error) {
      if (!onError) throw error;
      onError(baseUrl, layer);
    }
  }
  return [...records.values()];
}
