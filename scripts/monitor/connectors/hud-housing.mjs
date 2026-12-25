import { REGION } from '../../../src/region.js';
import { isHttpUrl } from '../../../src/lib/listing-rules.js';
import { publicText, sha256 } from '../safe-fetch.mjs';
import { candidate, countyFor, normalizePhone, safeRecord } from '../dedup-and-score.mjs';

export const HUD_BASE = 'https://services.arcgis.com/VTyQ9soqVukalItT/ArcGIS/rest/services';

export const HUD_LAYERS = [
  { id: 'MULTIFAMILY_PROPERTIES_ASSISTED', kind: 'multifamily_assisted', category: 'Affordable and Senior Apartments', stateField: 'STD_ST', countyField: 'CNTY_NM2KX' },
  { id: 'USDA_Rural_Housing_Assets', kind: 'usda_rural_housing', category: 'Affordable and Senior Apartments', stateField: 'PRJ_ADDRESS_STATE', countyField: 'CNTY_NM2KX' },
  { id: 'LIHTC', kind: 'lihtc', category: 'Affordable and Senior Apartments', stateField: 'PROJ_ST', countyField: 'CNTY_NM2KX' },
  { id: 'Public_Housing_Authorities', kind: 'pha', category: 'Affordable and Senior Apartments', stateField: 'STD_ST', countyField: 'CNTY_NM2KX' },
];

// Explicit public organization columns per layer so personal contact names/emails
// (e.g. MGMT_CONTACT_FULL_NAME, MGMT_CONTACT_EMAIL_TEXT, EXEC_DIR_EMAIL, CONTACT) are never fetched.
const LAYER_OUT_FIELDS = {
  MULTIFAMILY_PROPERTIES_ASSISTED: 'OBJECTID,PROPERTY_ID,PROPERTY_NAME_TEXT,ADDRESS_LINE1_TEXT,ADDRESS_LINE2_TEXT,STD_ADDR,PLACED_BASE_CITY_NAME_TEXT,STD_CITY,STD_ST,STD_ZIP5,CNTY_NM2KX,CURCNTY_NM,PROPERTY_ON_SITE_PHONE_NUMBER,TOTAL_UNIT_COUNT,TOTAL_ASSISTED_UNIT_COUNT,CLIENT_GROUP_NAME,CLIENT_GROUP_TYPE,PROGRAM_TYPE1',
  USDA_Rural_Housing_Assets: 'OBJECTID,PROJECT_NAME,PRJ_ADDRESS_LINE1,PRJ_ADDRESS_CITY,PRJ_ADDRESS_STATE,PRJ_ADDRESS_ZIP,STD_ADDR,STD_CITY,STD_ST,STD_ZIP5,CNTY_NM2KX,CURCNTY_NM,TOTAL_UNITS,HUD_UNITS,RA_UNITS,RENTAL_DESIGNATION,MGMT_AGENT_PH_NBR,MGMT_AGENT_WEBPAGE',
  LIHTC: 'OBJECTID,HUD_ID,PROJECT,PROJ_ADD,PROJ_CTY,PROJ_ST,PROJ_ZIP,STD_ADDR,STD_CITY,STD_ST,STD_ZIP5,CNTY_NM2KX,CURCNTY_NM,CO_TEL,N_UNITS,LI_UNITS,TYPE',
  Public_Housing_Authorities: 'OBJECTID,PARTICIPANT_CODE,FORMAL_PARTICIPANT_NAME,HA_PHN_NUM,HA_PROGRAM_TYPE,SECTION8_UNITS_CNT,TOTAL_UNITS,PHA_TOTAL_UNITS,STD_ADDR,STD_CITY,STD_ST,STD_ZIP5,CNTY_NM2KX,CURCNTY_NM',
};

const PAGE_SIZE = 1000;
const MAX_RECORD_BYTES = 16384;
const MAX_RECORDS_PER_LAYER = 5000;

const scalarStr = (v, max = 300) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) return null;
  const s = String(v).trim();
  return s.length > max ? null : s;
};
const firstStr = (values, max = 300) => {
  for (const v of values) {
    const s = scalarStr(v, max);
    if (s) return s;
  }
  return '';
};
const cleanUnitCount = v => {
  if (v === undefined || v === null || v === '') return undefined;
  let n;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || !Number.isInteger(v)) return undefined;
    n = v;
  } else if (typeof v === 'string' && /^\d{1,6}$/.test(v.trim())) {
    n = Number(v.trim());
  } else {
    return undefined;
  }
  return n >= 0 && n <= 100000 ? n : undefined;
};

function hudAgeGroups(a, layer, name) {
  if (layer?.kind === 'pha') return ['Adults', 'Seniors'];
  const indicators = [a.CLIENT_GROUP_NAME, a.CLIENT_GROUP_TYPE, a.PROGRAM_TYPE1, a.RENTAL_DESIGNATION, a.TYPE]
    .map(v => scalarStr(v, 100))
    .filter(Boolean)
    .join(' ');
  if (/\bfamil(?:y|ies)\b/i.test(indicators)) return undefined;
  if (/\b(?:202|elderly|seniors?|aged)\b/i.test(indicators) || /\b(?:section\s*202|elderly|seniors?)\b/i.test(name)) {
    return ['Seniors'];
  }
  return undefined;
}
const quote = s => "'" + String(s).replaceAll("'", "''") + "'";

/** Build an ArcGIS FeatureServer query for one HUD/USDA affordable housing layer. */
export function buildHudQuery(layer, region = REGION, offset = 0) {
  const state = (scalarStr(region.stateCode || region.state || 'NY', 20) || 'NY').toUpperCase();
  const stateField = layer?.stateField || 'STD_ST';
  const query = new URLSearchParams({
    f: 'json',
    returnGeometry: 'false',
    where: `${stateField}=${quote(state)}`,
    orderByFields: 'OBJECTID ASC',
    resultRecordCount: String(PAGE_SIZE),
    resultOffset: String(offset),
    outFields: LAYER_OUT_FIELDS[layer.id] || '*',
  });
  return `${HUD_BASE}/${encodeURIComponent(layer.id)}/FeatureServer/0/query?${query}`;
}

/** Screen and normalize one HUD/USDA ArcGIS housing record into a public directory candidate. */
export function normalizeHudRecord(row, layer, region = REGION) {
  if (!safeRecord(row) || Array.isArray(row)) return;
  const a = row.attributes || row;
  if (!a || typeof a !== 'object' || Array.isArray(a) || !safeRecord(a)) return;

  const state = firstStr([a[layer?.stateField], a.STD_ST, a.PRJ_ADDRESS_STATE, a.PROJ_ST, a.state], 20);
  const town = firstStr([a.STD_CITY, a.PRJ_ADDRESS_CITY, a.PROJ_CTY, a.PLACED_BASE_CITY_NAME_TEXT, a.city], 80);
  const rawCounty = firstStr([a[layer?.countyField], a.CNTY_NM2KX, a.CURCNTY_NM, a.COUNTY_NAME], 80);
  const zip = firstStr([a.STD_ZIP5, a.PRJ_ADDRESS_ZIP, a.PROJ_ZIP, a.zip], 20);
  const townMatch = !rawCounty && town
    ? Object.entries(region.townCounty || {}).find(([t]) => t.toLowerCase() === town.toLowerCase())?.[1]
    : '';
  const zip5 = zip.match(/^(\d{5})/)?.[1] || '';
  const zipMatch = !rawCounty && !townMatch && zip5 ? region.zips?.[zip5] : '';
  const county = countyFor(rawCounty || townMatch || zipMatch, region, state);
  if (!county) return;

  const id = firstStr([a.PROPERTY_ID, a.HUD_ID, a.PARTICIPANT_CODE, a.OBJECTID], 60);
  const name = firstStr([a.PROPERTY_NAME_TEXT, a.PROJECT_NAME, a.PROJECT, a.FORMAL_PARTICIPANT_NAME, a.name], 200);
  const street = firstStr([a.ADDRESS_LINE1_TEXT, a.PRJ_ADDRESS_LINE1, a.PROJ_ADD, a.STD_ADDR, a.address], 200);
  const street2 = firstStr([a.ADDRESS_LINE2_TEXT], 100);
  if (!name) return;
  const address = [street, street2, town, zip].filter(Boolean).join(', ');
  if (address.length > 300) return;

  // Separate direct property contacts from management-company contacts so
  // management agent numbers/websites are never proposed over direct property info.
  const directPhone = normalizePhone(firstStr([a.PROPERTY_ON_SITE_PHONE_NUMBER, a.STD_PHONE_NUM, a.HA_PHN_NUM, a.PH_PHONE, a.phone], 40));
  const rawDirectWeb = firstStr([a.WEBSITE, a.website], 500);
  const directWebsite = isHttpUrl(rawDirectWeb) && rawDirectWeb.length <= 500 ? rawDirectWeb : '';

  const mgmtPhone = normalizePhone(firstStr([a.MGMT_AGENT_PH_NBR, a.CO_TEL], 40));
  const rawMgmtWeb = firstStr([a.MGMT_AGENT_WEBPAGE], 500);
  const mgmtWebsite = isHttpUrl(rawMgmtWeb) && rawMgmtWeb.length <= 500 ? rawMgmtWeb : '';

  const contactProvenance = (directPhone || directWebsite)
    ? 'property'
    : (mgmtPhone || mgmtWebsite) ? 'management_agent' : undefined;

  const totalUnits = cleanUnitCount(a.PHA_TOTAL_UNITS ?? a.TOTAL_UNIT_COUNT ?? a.TOTAL_UNITS ?? a.N_UNITS);
  const assistedUnits = cleanUnitCount(a.TOTAL_ASSISTED_UNIT_COUNT ?? a.RA_UNITS ?? a.LI_UNITS ?? a.SECTION8_UNITS_CNT);
  const ageGroups = hudAgeGroups(a, layer, name);

  const item = candidate({
    source_kind: 'hud',
    external_id: id ? `${layer.id}:${id}` : undefined,
    name,
    category: layer.category,
    county,
    state,
    town,
    phone: directPhone,
    website: directWebsite,
    address,
    payload: {
      layer: layer.id,
      hud_kind: layer.kind,
      ...(contactProvenance && { contact_provenance: contactProvenance }),
      ...(mgmtPhone && { management_phone: mgmtPhone }),
      ...(mgmtWebsite && { management_website: mgmtWebsite }),
      ...(totalUnits !== undefined && { total_units: totalUnits }),
      ...(assistedUnits !== undefined && { assisted_units: assistedUnits }),
      cost: ['Sliding scale'],
      ...(ageGroups && { age_groups: ageGroups }),
    },
  }, region);
  if (!item || Buffer.byteLength(JSON.stringify(item), 'utf8') > MAX_RECORD_BYTES) return;
  return item;
}

/** Query HUD Multifamily Assisted, USDA Rural Housing, LIHTC, and PHA FeatureServers. */
export async function hudHousing({
  region = REGION,
  layers = HUD_LAYERS,
  onError,
  onSuccess,
  maxPages = 10,
  ...options
} = {}) {
  const records = new Map();
  const cap = Math.max(1, Math.min(20, Number(maxPages) || 10));
  for (const layer of layers) {
    const baseUrl = buildHudQuery(layer, region, 0);
    try {
      const seen = new Set();
      const layerRecords = new Map();
      let offset = 0;
      for (let n = 0; n < cap; n++) {
        const result = JSON.parse(await publicText(buildHudQuery(layer, region, offset), {
          maxBytes: 16 * 1024 * 1024,
          ...options,
        }));
        const rows = result?.features;
        if (result?.error || !Array.isArray(rows) || (!rows.length && result.exceededTransferLimit)) {
          throw new Error('Incomplete HUD results');
        }
        const key = sha256(JSON.stringify(rows.map(row => row?.attributes?.OBJECTID ?? row?.OBJECTID ?? row)));
        if (seen.has(key)) throw new Error('Repeated HUD page');
        seen.add(key);
        for (const row of rows) {
          const item = normalizeHudRecord(row, layer, region);
          if (item && !layerRecords.has(item.external_id)) {
            layerRecords.set(item.external_id, item);
            if (layerRecords.size > MAX_RECORDS_PER_LAYER) throw new Error('HUD record limit reached');
          }
        }
        if (!result.exceededTransferLimit) break;
        offset += rows.length;
        if (n + 1 >= cap) throw new Error('HUD page limit reached');
      }
      for (const [k, item] of layerRecords) {
        if (!records.has(k)) records.set(k, item);
      }
      onSuccess?.(baseUrl);
    } catch (error) {
      if (!onError) throw error;
      onError(baseUrl);
    }
  }
  return [...records.values()];
}
